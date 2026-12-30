"""Pydantic contracts for the Copilot tool boundary."""

from datetime import date
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

ToolKind = Literal["read", "proposal", "mutation"]


class TaskSearchInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    query: str | None = Field(default=None, min_length=1, max_length=200)
    done: bool | None = Field(default=None, strict=True)
    due_before: date | None = None
    limit: int = Field(default=20, ge=1, le=20, strict=True)


class NoteSearchInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    query: str = Field(min_length=1, max_length=200)
    limit: int = Field(default=20, ge=1, le=20, strict=True)


class TaskSearchItem(BaseModel):
    id: UUID
    title: str
    done: bool
    priority: str
    due_date: date | None
    parent_id: UUID | None

    model_config = ConfigDict(from_attributes=True)


class ToolCall(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    arguments: dict[str, Any] = Field(default_factory=dict)


class ToolResult(BaseModel):
    ok: bool
    data: Any = None
    error_code: str | None = None
    error_message: str | None = None


class ToolProposal(BaseModel):
    """A user-confirmable mutation; never represents a completed write."""

    id: UUID
    tool_name: str
    user_id: UUID
    payload: dict[str, Any]
    status: Literal["pending", "confirmed", "rejected", "expired"] = "pending"
