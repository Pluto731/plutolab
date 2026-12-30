"""Services package for PlutoLab API."""

from plutolab_api.services.chat import (
    RAGChatService,
)
from plutolab_api.services.doc_parser import (
    DocParseError,
    DocumentParser,
    ParsedDocument,
    ParsedPage,
)
from plutolab_api.services.embedder import (
    EMBEDDING_DIM,
    EmbeddingError,
    EmbeddingService,
    generate_mock_vector,
)
from plutolab_api.services.ingestion import (
    DocumentIngestionService,
)
from plutolab_api.services.notes import (
    list_notes,
    search_notes,
    to_summary,
)
from plutolab_api.services.retriever import (
    HybridRetriever,
    SearchMode,
)
from plutolab_api.services.tasks import (
    list_tasks,
    search_tasks,
)
from plutolab_api.services.text_splitter import (
    DocumentChunk,
    RecursiveSplitter,
    count_tokens,
)

__all__ = [
    "EMBEDDING_DIM",
    "DocParseError",
    "DocumentChunk",
    "DocumentIngestionService",
    "DocumentParser",
    "EmbeddingError",
    "EmbeddingService",
    "HybridRetriever",
    "ParsedDocument",
    "ParsedPage",
    "RAGChatService",
    "RecursiveSplitter",
    "SearchMode",
    "count_tokens",
    "generate_mock_vector",
    "list_notes",
    "list_tasks",
    "search_notes",
    "search_tasks",
    "to_summary",
]
