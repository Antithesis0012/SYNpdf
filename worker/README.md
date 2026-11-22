# worker (Phase 2)

Consumes the `pdf-jobs` Redis Stream (consumer group, 2 replicas), extracts page count, page-1 thumbnail and text preview with poppler-utils, and marks PDFs `ready` or `failed`.
