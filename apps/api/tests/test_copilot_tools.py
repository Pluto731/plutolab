"""Unit/integration coverage for the initial read-only Copilot tools."""

from datetime import UTC, date, datetime
from uuid import uuid4

import pytest
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from plutolab_api.models.note import Note
from plutolab_api.models.task import Task
from plutolab_api.models.user import User
from plutolab_api.services import notes, tasks
from plutolab_api.services.copilot.contracts import NoteSearchInput, TaskSearchInput
from plutolab_api.services.copilot.registry import get_default_registry
from plutolab_api.services.copilot.tools.notes import search_notes
from plutolab_api.services.copilot.tools.tasks import search_tasks


async def _user(db: AsyncSession, email: str) -> User:
    user = User(email=email, password_hash="test-hash")
    db.add(user)
    await db.flush()
    return user


def _timestamps() -> tuple[datetime, datetime]:
    now = datetime.now(UTC)
    return now, now


@pytest.mark.asyncio
async def test_registry_exposes_only_explicit_read_tools() -> None:
    registry = get_default_registry()
    assert registry.names() == ("search_tasks", "search_notes")
    assert [tool.name for tool in registry.read_only()] == ["search_tasks", "search_notes"]
    assert registry.get("search_notes").json_schema()["required"] == ["query"]
    with pytest.raises(KeyError):
        registry.get("delete_note")


def test_tool_input_limits_and_defaults() -> None:
    assert TaskSearchInput().limit == 20
    assert NoteSearchInput(query="中文").limit == 20
    with pytest.raises(ValidationError):
        TaskSearchInput(limit=21)
    with pytest.raises(ValidationError):
        NoteSearchInput(query="")
    assert TaskSearchInput(done=False).query is None
    assert NoteSearchInput(query=" 中文 ").query == "中文"
    with pytest.raises(ValidationError):
        TaskSearchInput.model_validate({"done": "false"})


@pytest.mark.parametrize("model", [TaskSearchInput, NoteSearchInput])
def test_tool_input_rejects_ambiguous_filters(
    model: type[TaskSearchInput] | type[NoteSearchInput],
) -> None:
    for arguments in (
        {"query": " \t "},
        {"query": "中文", "limit": True},
        {"query": "中文", "user_id": str(uuid4())},
        {"query": "中文", "limt": 1},
    ):
        with pytest.raises(ValidationError):
            model.model_validate(arguments)


@pytest.mark.asyncio
async def test_search_notes_isolates_users_and_returns_excerpt(
    db_session: AsyncSession,
) -> None:
    owner = await _user(db_session, f"owner-{uuid4()}@example.com")
    other = await _user(db_session, f"other-{uuid4()}@example.com")
    created_at, updated_at = _timestamps()
    db_session.add_all(
        [
            Note(
                user_id=owner.id,
                title="中文计划",
                content="这是只属于本人的内容" + "x" * 200,
                tags=[],
                created_at=created_at,
                updated_at=updated_at,
            ),
            Note(
                user_id=other.id,
                title="中文计划",
                content="不应被返回",
                tags=[],
                created_at=created_at,
                updated_at=updated_at,
            ),
        ]
    )
    await db_session.flush()

    result = await search_notes(db_session, owner.id, NoteSearchInput(query="中文"))
    assert len(result) == 1
    assert result[0].title == "中文计划"
    assert len(result[0].excerpt) == 160


@pytest.mark.asyncio
async def test_search_tasks_filters_status_date_and_limit(
    db_session: AsyncSession,
) -> None:
    owner = await _user(db_session, f"task-owner-{uuid4()}@example.com")
    other = await _user(db_session, f"task-other-{uuid4()}@example.com")
    cutoff = date(2026, 9, 15)
    first = Task(user_id=owner.id, title="准备报告", due_date=cutoff, sort_order=1)
    second = Task(user_id=owner.id, title="提交报告", due_date=cutoff, sort_order=2)
    db_session.add_all(
        [
            first,
            second,
            Task(user_id=other.id, title="准备报告", due_date=cutoff, sort_order=-1),
            Task(user_id=owner.id, title="准备报告", done=True, due_date=cutoff),
            Task(user_id=owner.id, title="准备报告", due_date=date(2026, 9, 16)),
            Task(user_id=owner.id, title="准备报告", due_date=None),
            Task(user_id=owner.id, title="准备材料", due_date=cutoff),
        ]
    )
    await db_session.flush()

    arguments = TaskSearchInput(query="报告", done=False, due_before=cutoff)
    result = await search_tasks(db_session, owner.id, arguments)
    assert [item.id for item in result] == [first.id, second.id]
    assert all(not item.done for item in result)

    limited = TaskSearchInput(query="报告", done=False, due_before=cutoff, limit=1)
    result = await search_tasks(db_session, owner.id, limited)
    assert [item.id for item in result] == [first.id]


@pytest.mark.asyncio
async def test_blank_search_does_not_return_all_records(db_session: AsyncSession) -> None:
    owner = await _user(db_session, f"blank-{uuid4()}@example.com")
    task = Task(user_id=owner.id, title="example")
    db_session.add_all([task, Note(user_id=owner.id, title="example")])
    await db_session.flush()

    assert await notes.search_notes(db_session, owner.id, " \t ") == []
    assert await tasks.search_tasks(db_session, owner.id, query=" \t ") == []
    unfiltered = await search_tasks(db_session, owner.id, TaskSearchInput())
    assert [item.id for item in unfiltered] == [task.id]


@pytest.mark.asyncio
@pytest.mark.parametrize("query", ["%", "_", "\\", "/"])
async def test_tools_match_literal_characters(db_session: AsyncSession, query: str) -> None:
    owner = await _user(db_session, f"literal-{uuid4()}@example.com")
    text = f"before{query}after"
    by_title = Note(user_id=owner.id, title=text)
    by_content = Note(user_id=owner.id, title="other", content=text)
    task = Task(user_id=owner.id, title=text)
    db_session.add_all(
        [
            by_title,
            by_content,
            task,
            Note(user_id=owner.id, title="beforeXafter", content="ordinary content"),
            Task(user_id=owner.id, title="beforeXafter"),
        ]
    )
    await db_session.flush()

    note_results = await search_notes(db_session, owner.id, NoteSearchInput(query=query))
    task_results = await search_tasks(db_session, owner.id, TaskSearchInput(query=query))
    assert {item.id for item in note_results} == {by_title.id, by_content.id}
    assert [item.id for item in task_results] == [task.id]
