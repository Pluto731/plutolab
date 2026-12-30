"""Read-only task search tool."""

from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from plutolab_api.services.copilot.contracts import TaskSearchInput, TaskSearchItem
from plutolab_api.services.copilot.registry import ToolDefinition
from plutolab_api.services.tasks import search_tasks as search_tasks_query


async def search_tasks(
    db: AsyncSession, user_id: UUID, arguments: TaskSearchInput
) -> list[TaskSearchItem]:
    tasks = await search_tasks_query(
        db,
        user_id,
        query=arguments.query,
        done=arguments.done,
        due_before=arguments.due_before,
        limit=arguments.limit,
    )
    return [TaskSearchItem.model_validate(task) for task in tasks]


DEFINITION = ToolDefinition(
    name="search_tasks",
    description="Search the authenticated user's tasks by title and status.",
    kind="read",
    input_model=TaskSearchInput,
    handler=search_tasks,
)
