"""Explicit allow-list for Copilot tools."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel

from plutolab_api.services.copilot.contracts import ToolKind

ToolHandler = Callable[..., Awaitable[Any]]


@dataclass(frozen=True, slots=True)
class ToolDefinition:
    name: str
    description: str
    kind: ToolKind
    input_model: type[BaseModel]
    handler: ToolHandler

    def json_schema(self) -> dict[str, Any]:
        return self.input_model.model_json_schema()


class ToolRegistry:
    def __init__(self, definitions: tuple[ToolDefinition, ...] = ()) -> None:
        self._definitions: dict[str, ToolDefinition] = {}
        for definition in definitions:
            self.register(definition)

    def register(self, definition: ToolDefinition) -> None:
        if definition.name in self._definitions:
            raise ValueError(f"Tool already registered: {definition.name}")
        self._definitions[definition.name] = definition

    def get(self, name: str) -> ToolDefinition:
        try:
            return self._definitions[name]
        except KeyError:
            raise KeyError(f"Unknown Copilot tool: {name}") from None

    def names(self) -> tuple[str, ...]:
        return tuple(self._definitions)

    def read_only(self) -> tuple[ToolDefinition, ...]:
        return tuple(
            definition for definition in self._definitions.values() if definition.kind == "read"
        )


def get_default_registry() -> ToolRegistry:
    from plutolab_api.services.copilot.tools.notes import DEFINITION as NOTES_DEFINITION
    from plutolab_api.services.copilot.tools.tasks import DEFINITION as TASKS_DEFINITION

    return ToolRegistry((TASKS_DEFINITION, NOTES_DEFINITION))
