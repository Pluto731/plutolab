"""Exercise both fixed routes without sending requests outside the test process."""

import json
from dataclasses import replace

import httpx
import pytest
from pydantic import SecretStr

from plutolab_api.services.agent_provider import (
    OpenAITextProvider,
    ProviderError,
    ProviderRequest,
    RoutedTextProvider,
)


def deepseek_request() -> ProviderRequest:
    return ProviderRequest(
        key=SecretStr("fake-deepseek-key"),
        messages=[{"role": "user", "content": "hello"}],
        model="deepseek-flash",
        max_output_tokens=72,
        provider="deepseek",
    )


def completion(*, calls: int = 0) -> httpx.Response:
    message: dict[str, object] = {"content": "ok"}
    if calls:
        message = {
            "content": None,
            "tool_calls": [
                {
                    "id": f"call_{index}",
                    "type": "function",
                    "function": {"name": "search_notes", "arguments": '{"query":"hello"}'},
                }
                for index in range(calls)
            ],
        }
    return httpx.Response(
        200,
        json={
            "choices": [{"message": message, "finish_reason": "tool_calls" if calls else "stop"}],
            "usage": {"prompt_tokens": 8, "completion_tokens": 3},
        },
    )


@pytest.mark.parametrize("with_tools", [False, True])
async def test_deepseek_request_and_tool_response(with_tools: bool) -> None:
    tools: list[dict[str, object]] = (
        [{"type": "function", "function": {"name": "search_notes"}}] if with_tools else []
    )
    request = replace(deepseek_request(), tools=tools)

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.method == "POST"
        assert str(req.url) == "https://api.deepseek.com/chat/completions"
        assert req.headers["Authorization"] == "Bearer fake-deepseek-key"
        assert json.loads(req.content) == {
            "model": "deepseek-flash",
            "messages": request.messages,
            "stream": False,
            "max_tokens": 72,
            "thinking": {"type": "disabled"},
            **({"tools": tools} if with_tools else {}),
        }
        return completion(calls=int(with_tools))

    result = await RoutedTextProvider(transport=httpx.MockTransport(handler)).complete(request)
    assert (result.input_tokens, result.output_tokens) == (8, 3)
    if with_tools:
        assert result.tool is not None and result.tool.function.name == "search_notes"
        assert result.tool.function.arguments == '{"query":"hello"}'
    else:
        assert result.text == "ok" and result.tool is None


async def test_routed_openai_preserves_payload_and_402_semantics() -> None:
    request = ProviderRequest(
        key=SecretStr("fake-openai-key"), messages=[], tools=[{"type": "function"}]
    )

    def handler(req: httpx.Request) -> httpx.Response:
        assert str(req.url) == "https://api.openai.com/v1/chat/completions"
        assert req.headers["Authorization"] == "Bearer fake-openai-key"
        assert json.loads(req.content) == {
            "model": "gpt-4o-mini",
            "messages": [],
            "stream": False,
            "max_completion_tokens": 2048,
            "n": 1,
            "store": False,
            "tools": request.tools,
            "parallel_tool_calls": False,
        }
        return httpx.Response(402)

    with pytest.raises(ProviderError, match=r"^provider_invalid$") as caught:
        await RoutedTextProvider(transport=httpx.MockTransport(handler)).complete(request)
    assert not caught.value.balance_exhausted


async def test_no_cross_provider_fallback_or_unknown_models() -> None:
    def never(req: httpx.Request) -> httpx.Response:
        pytest.fail("Requests with an invalid provider or model must not reach transport")

    transport = httpx.MockTransport(never)
    request = deepseek_request()
    with pytest.raises(ProviderError, match=r"^unsupported_model$"):
        await OpenAITextProvider(transport=transport).complete(request)
    routed = RoutedTextProvider(transport=transport)
    for invalid in (
        replace(request, provider="openai"),
        replace(request, model="gpt-4o-mini"),
        replace(request, model="other"),
    ):
        with pytest.raises(ProviderError, match=r"^unsupported_model$"):
            await routed.complete(invalid)


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (307, "provider_invalid"),
        (401, "provider_auth"),
        (402, "provider_invalid"),
        (403, "provider_auth"),
        (429, "provider_rate_limit"),
        (503, "provider_unavailable"),
    ],
)
async def test_deepseek_status_is_sanitized(status: int, code: str) -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        assert req.url.host == "api.deepseek.com"
        return httpx.Response(
            status, text="private detail", headers={"Location": "https://example.invalid/"}
        )

    with pytest.raises(ProviderError) as caught:
        await RoutedTextProvider(transport=httpx.MockTransport(handler)).complete(
            deepseek_request()
        )
    assert str(caught.value) == code
    assert caught.value.auth_status == (status if status in {401, 403} else None)
    assert caught.value.balance_exhausted is (status == 402)


@pytest.mark.parametrize("multiple_tools", [True, False])
async def test_deepseek_rejects_parallel_calls_or_oversize_payload(multiple_tools: bool) -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        if multiple_tools:
            return completion(calls=2)
        return httpx.Response(200, content=completion().content + b" " * 262144)

    with pytest.raises(ProviderError, match=r"^provider_invalid$"):
        await RoutedTextProvider(transport=httpx.MockTransport(handler)).complete(
            deepseek_request()
        )
