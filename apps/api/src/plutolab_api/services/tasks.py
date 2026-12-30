"""Read-only task queries shared by HTTP routes and Copilot tools."""

from datetime import date
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from plutolab_api.models.task import Task


async def list_tasks(db: AsyncSession, user_id: UUID) -> list[Task]:
    result = await db.scalars(
        select(Task)
        .where(Task.user_id == user_id)
        .order_by(Task.sort_order.asc(), Task.created_at.desc())
    )
    return list(result.all())


async def search_tasks(
    db: AsyncSession,
    user_id: UUID,
    *,
    query: str | None = None,
    done: bool | None = None,
    due_before: date | None = None,
    limit: int = 20,
) -> list[Task]:
    stmt = select(Task).where(Task.user_id == user_id)
    if query is not None:
        normalized = query.strip()
        if not normalized:
            return []
        stmt = stmt.where(Task.title.icontains(normalized, autoescape=True))
    if done is not None:
        stmt = stmt.where(Task.done.is_(done))
    if due_before is not None:
        stmt = stmt.where(Task.due_date <= due_before)
    stmt = stmt.order_by(Task.sort_order.asc(), Task.created_at.desc()).limit(limit)
    result = await db.scalars(stmt)
    return list(result.all())
