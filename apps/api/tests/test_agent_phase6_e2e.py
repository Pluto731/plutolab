"""Phase 6 local full flow through authenticated APIs, outbox, mock worker and SSE."""

import json

import httpx
import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker

from plutolab_api.api.v1.agent_runs import get_run_sessions
from plutolab_api.core.crypto import encrypt
from plutolab_api.models.user_api_key import UserApiKey
from plutolab_api.services.agent_provider import OpenAITextProvider, RoutedTextProvider
from plutolab_api.services.agent_run_queue import (
    RunMessage,
    RunReceipt,
    dispatch_due,
    process_run_receipt,
)
from tests.test_agent_contracts import definition
from tests.test_agent_execution import completion
from tests.test_agent_github import payload as github_payload
from tests.test_agents import agent_client as agent_client
from tests.test_agents import auth as auth
from tests.test_agents import local_only as local_only
from tests.test_review_domain import owners as owners
from tests.test_review_domain import review_db as review_db
from tests.test_review_domain import review_engine as review_engine


class MemoryBroker:
    def __init__(self):
        self.messages = []
        self.acked = []

    async def publish(self, message):
        self.messages.append(message)
        return "1"

    async def receive(self):
        return None

    async def acknowledge(self, receipt):
        self.acked.append(receipt.receipt_id)


@pytest.mark.parametrize(
    "case", ["success", "mixed", "missing_key", "budget_exceeded", "provider_invalid"]
)
async def test_deepseek_github_template_to_manual_note(
    agent_client, owners, review_db, monkeypatch, case
):
    headers = auth(owners[0])
    workflow = await agent_client.post(
        "/api/v1/workflows/templates/github-monthly-research/versions/1/import",
        json={"provider": "deepseek"},
        headers=headers,
    )
    assert workflow.status_code == 201
    if case == "mixed":
        reviewer = await agent_client.post("/api/v1/agents", json=definition(), headers=headers)
        assert reviewer.status_code == 201
        graph = workflow.json()["graph"]
        review = next(node for node in graph["nodes"] if node["id"] == "review")
        review.update(agent_id=reviewer.json()["id"], agent_version=1)
        workflow = await agent_client.post(
            "/api/v1/workflows", json={"name": "mixed", "graph": graph}, headers=headers
        )
        assert workflow.status_code == 201
    for provider in ("deepseek", "openai"):
        if case == "success" and provider == "openai":
            continue
        if case == "missing_key" and provider == "deepseek":
            continue
        response = await agent_client.post(
            "/api/v1/users/me/api-keys",
            json={"provider": provider, "key": f"fixture-{provider}-only"},
            headers=headers,
        )
        assert response.status_code == 201
    budget = {"max_cost_microusd": 1} if case == "budget_exceeded" else {}
    created = await agent_client.post(
        f"/api/v1/workflows/{workflow.json()['id']}/runs",
        json={"workflow_version": 1, "text": "2026-08", "policy": {"budget": budget}},
        headers={**headers, "Idempotency-Key": "deepseek-test"},
    )
    assert created.status_code == 202
    path = f"/api/v1/runs/{created.json()['id']}"
    sessions = async_sessionmaker(
        bind=review_db.bind, expire_on_commit=False, join_transaction_mode="create_savepoint"
    )
    broker = MemoryBroker()
    async with sessions() as db:
        assert await dispatch_due(db, broker) == 1
    calls = []
    source = "https://github.com/example/research"

    async def github(_transport, request):
        assert request.url.host == "api.github.com"
        assert "authorization" not in request.headers
        calls.append("github")
        return httpx.Response(200, json=github_payload())

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", github)

    def complete(request):
        provider = "openai" if case == "mixed" and len(calls) == 3 else "deepseek"
        assert request.url.host == f"api.{provider}.com"
        assert request.headers["Authorization"] == f"Bearer fixture-{provider}-only"
        data = json.loads(request.content)
        assert data["model"] == ("deepseek-flash" if provider == "deepseek" else "gpt-4o-mini")
        calls.append("model")
        if case == "provider_invalid":
            return httpx.Response(402, text="private provider error")
        if len(calls) == 1:
            tool = {"name": "search_github", "arguments": '{"month":"2026-08"}'}
            return httpx.Response(200, json=completion(None, tool=tool))
        assert source in data["messages"][-1]["content"]
        return httpx.Response(200, json=completion(f"Report: {source}"))

    state = await process_run_receipt(
        sessions,
        broker,
        RunReceipt("deepseek", broker.messages[0]),
        RoutedTextProvider(transport=httpx.MockTransport(complete)),
    )
    review_db.expire_all()
    detail = (await agent_client.get(path, headers=headers)).json()
    nodes = {node["node_id"]: node for node in detail["nodes"]}
    assert "fixture-" not in str(detail) and "private provider error" not in str(detail)
    if case not in {"success", "mixed"}:
        assert state == "failed" and nodes["research"]["error_code"] == case
        assert nodes["review"]["state"] == "skipped"
        if case == "provider_invalid":
            events = (await agent_client.get(f"{path}/events", headers=headers)).json()["items"]
            assert "provider_balance_402" in {event["summary"] for event in events}
            assert calls == ["model"]
        else:
            assert not calls and detail["charged_cost_microusd"] == 0
        return

    assert state == "succeeded" and calls == ["model", "github", "model", "model"]
    # 100 input + 20 output per completion. OpenAI reviewer costs 27 instead of 54.
    assert detail["charged_cost_microusd"] == 2 * 54 + (27 if case == "mixed" else 54)
    assert (await agent_client.get("/api/v1/notes", headers=headers)).json() == []
    saved = await agent_client.post(
        "/api/v1/notes",
        json={"title": "GitHub", "content": nodes["review"]["output"]},
        headers=headers,
    )
    assert saved.status_code == 201
    read = await agent_client.get(f"/api/v1/notes/{saved.json()['id']}", headers=headers)
    assert read.json()["content"] == f"Report: {source}"


async def test_agent_workflow_run_worker_events_history_and_snapshot_rerun(
    agent_client, owners, review_db
):
    user = owners[0]
    headers = auth(user)
    other_headers = auth(owners[1])
    agent = await agent_client.post(
        "/api/v1/agents",
        json=definition(role_prompt="用证据总结输入，不编造来源。"),
        headers=headers,
    )
    assert agent.status_code == 201, agent.text
    workflow = await agent_client.post(
        "/api/v1/workflows",
        json={
            "name": "全链路验收",
            "graph": {
                "nodes": [
                    {
                        "id": "research",
                        "agent_id": agent.json()["id"],
                        "agent_version": 1,
                    }
                ],
                "edges": [],
            },
            "layout": {},
        },
        headers=headers,
    )
    assert workflow.status_code == 201, workflow.text
    review_db.add(
        UserApiKey(
            user_id=user.id,
            provider="openai",
            key_ciphertext=encrypt("fixture-e2e-key"),
            key_preview="test",
        )
    )
    await review_db.commit()
    created = await agent_client.post(
        f"/api/v1/workflows/{workflow.json()['id']}/runs",
        json={"workflow_version": 1, "text": "private e2e input"},
        headers={**headers, "Idempotency-Key": "phase6-e2e-run"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]

    sessions = async_sessionmaker(
        bind=review_db.bind, expire_on_commit=False, join_transaction_mode="create_savepoint"
    )
    broker = MemoryBroker()
    async with sessions() as db:
        assert await dispatch_due(db, broker) == 1
    assert broker.messages == [RunMessage(run_id=run_id)]

    def complete(_request):
        return httpx.Response(
            200,
            json={
                "choices": [{"finish_reason": "stop", "message": {"content": "e2e safe result"}}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 20},
            },
        )

    receipt = RunReceipt("e2e-receipt", broker.messages[0])
    state = await process_run_receipt(
        sessions, broker, receipt, OpenAITextProvider(transport=httpx.MockTransport(complete))
    )
    assert state == "succeeded" and broker.acked == ["e2e-receipt"]
    review_db.expire_all()

    detail = await agent_client.get(f"/api/v1/runs/{run_id}", headers=headers)
    assert detail.status_code == 200
    assert detail.json()["state"] == "succeeded"
    assert detail.json()["nodes"][0]["output"] == "e2e safe result"
    assert "private e2e input" not in detail.text and "fixture-e2e-key" not in detail.text
    assert (await agent_client.get("/api/v1/runs", headers=headers)).json()["total"] == 1
    assert (
        await agent_client.get(f"/api/v1/runs/{run_id}", headers=other_headers)
    ).status_code == 404

    events = await agent_client.get(f"/api/v1/runs/{run_id}/events", headers=headers)
    assert [event["sequence"] for event in events.json()["items"]] == [1, 2, 3, 4]
    agent_client._transport.app.dependency_overrides[get_run_sessions] = lambda: sessions
    replay = await agent_client.get(
        f"/api/v1/runs/{run_id}/events/stream",
        headers={**headers, "Last-Event-ID": "2"},
    )
    assert replay.status_code == 200 and "id: 3" in replay.text and "id: 4" in replay.text
    assert "private e2e input" not in replay.text and "e2e safe result" not in replay.text

    rerun = await agent_client.post(
        f"/api/v1/runs/{run_id}/rerun",
        json={"mode": "snapshot"},
        headers={**headers, "Idempotency-Key": "phase6-e2e-rerun"},
    )
    assert rerun.status_code == 202 and rerun.json()["id"] != run_id
