"""Read-only note search tool."""

from uuid import UUID

from sqlalchemy.ext.asyncio import AsyncSession

from plutolab_api.schemas.note import NoteSummary
from plutolab_api.services.copilot.contracts import NoteSearchInput
from plutolab_api.services.copilot.registry import ToolDefinition
from plutolab_api.services.notes import search_notes as search_notes_query


async def search_notes(
    db: AsyncSession, user_id: UUID, arguments: NoteSearchInput
) -> list[NoteSummary]:
    return await search_notes_query(db, user_id, arguments.query, limit=arguments.limit)


DEFINITION = ToolDefinition(
    name="search_notes",
    description="Search the authenticated user's notes by title or content.",
    kind="read",
    input_model=NoteSearchInput,
    handler=search_notes,
)
