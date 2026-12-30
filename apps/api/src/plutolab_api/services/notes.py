"""Read-only note queries shared by HTTP routes and Copilot tools."""

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from plutolab_api.models.note import Note
from plutolab_api.schemas.note import NoteSummary

EXCERPT_LEN = 160


def to_summary(note: Note) -> NoteSummary:
    return NoteSummary(
        id=note.id,
        title=note.title,
        excerpt=note.content[:EXCERPT_LEN],
        tags=note.tags or [],
        created_at=note.created_at,
        updated_at=note.updated_at,
    )


async def list_notes(
    db: AsyncSession,
    user_id: UUID,
    *,
    tag: str | None = None,
) -> list[NoteSummary]:
    stmt = select(Note).where(Note.user_id == user_id).order_by(Note.updated_at.desc())
    result = await db.scalars(stmt)
    notes = list(result.all())
    if tag:
        target = tag.strip().lower()
        notes = [note for note in notes if any(t.lower() == target for t in (note.tags or []))]
    return [to_summary(note) for note in notes]


async def search_notes(
    db: AsyncSession,
    user_id: UUID,
    query: str,
    *,
    limit: int | None = None,
) -> list[NoteSummary]:
    normalized = query.strip()
    if not normalized:
        return []
    stmt = (
        select(Note)
        .where(
            Note.user_id == user_id,
            Note.title.icontains(normalized, autoescape=True)
            | Note.content.icontains(normalized, autoescape=True),
        )
        .order_by(Note.updated_at.desc())
    )
    if limit is not None:
        stmt = stmt.limit(limit)
    result = await db.scalars(stmt)
    return [to_summary(note) for note in result.all()]
