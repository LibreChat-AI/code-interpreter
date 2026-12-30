# Extraction service

Reads documents for LibreChat (their text, a preview and the number of pages)
and works on pictures: checks them, turns them upright, makes them smaller and
converts them. Each file has a process of its own, which ends with it. That
process has no network, cannot start other programs and reaches no other file
that is being read.

Both programs come from [`@librechat/documents`](https://github.com/LibreChat-AI/LibreChat/tree/main/packages/api/documents),
the code LibreChat itself uses, so a file gives the same result in both places.
The service around it loads nothing but Node.

## Running it

```sh
docker compose -f packages/extraction/compose.yaml up -d --wait
```

`extraction-init` creates the token once. Clients read it from the volume
`extraction-token`; the service gets the volume `extraction-verifier`, which
holds only the SHA-256 of the token. To use a token of your own (64 lowercase
hexadecimal digits), mount a file with it for the clients and a file with its
SHA-256, also in hexadecimal digits, for the service. Both files must be
read-only (mode `0444`) and hold nothing else, not even a line break.

The service must be the first process of its container, so do not add
`init: true` or a shell in front of it.

| Variable | Default | |
|---|---|---|
| `EXTRACTION_CONCURRENCY` | `2` | Documents read at the same time. More than one per processor makes no file faster. |
| `EXTRACTION_PICTURE_CONCURRENCY` | as above | Pictures at the same time, beside the documents. |
| `EXTRACTION_PICTURE_MB` | `128` | The largest picture. `/jobs` must have room for the pictures of one moment and their results. |
| `EXTRACTION_DEADLINE_MS` | `60000` | Time for one file, its upload included. |
| `EXTRACTION_HEAP_MB` | `1024` | JavaScript memory of one document. Its private memory as a whole ends 1024 MB above that. |
| `EXTRACTION_REQUIRE_LANDLOCK` | | `true`: do not start on a kernel without Landlock ABI 3 (Linux 6.2). |
| `EXTRACTION_HOST`, `EXTRACTION_PORT` | `0.0.0.0`, `8000` | |
| `EXTRACTION_VERIFIER_FILE` | `/run/extraction-verifier/token.sha256` | |
| `EXTRACTION_JOBS_DIR` | `/jobs` | An empty directory for the files being read. |

Up to 64 more documents and as many pictures wait for a turn, each at most 30
seconds. They wait in their connection and not on the disk.

Most pictures need less than 200 MB of memory. One of 48 megapixels in a format
that takes much work, such as AVIF, needs about 900 MB, and none gets more than
1536 MB.

On a kernel without [Landlock](https://docs.kernel.org/userspace-api/landlock.html)
the service works on one file at a time and empties its directories in between.
Pictures then go before the documents that wait.
It says so when it starts and in `/v1/capabilities`.

## Protocol

| Request | Answer |
|---|---|
| `GET /v1/health` | `200` or `503`. The only request without a token. |
| `GET /v1/capabilities` | The operations with their formats and limits. |
| `POST /v1/extract-text` | `{ textBytes, segments: [{ kind, index, text }] }`, one segment per page of a PDF, else one. |
| `POST /v1/preview` | `{ html }`, a complete page. |
| `POST /v1/pdf-page-count` | `{ pages }` |
| `POST /v1/picture` | The new picture. What it is stands in a header, see below. |

In a Docker network that is internal, like the one in the Compose file, clients
must look up the IPv4 address of the service only.

A `POST` sends the file as its body, with these headers:

```
Authorization: Bearer <token>
Content-Type: application/octet-stream
Content-Length: <bytes>
X-Extraction-Version: 1
X-Extraction-Format: pdf
```

A preview also accepts `X-Extraction-Offline: 1`, for a page that loads nothing
from other servers, and `X-Extraction-Metafile-Limits`, a JSON object with
limits for EMF and WMF pictures.

Every answer to a document has `version`, `operation`, `format` and `inputSha256`.

For a picture, `X-Extraction-Picture` takes the place of `X-Extraction-Format`.
It holds the job as JSON:

```
X-Extraction-Picture: {"operation":"change","passes":[{"upright":true},{"format":"webp"}]}
```

The operations are `inspect`, `verify` and `change`. The readme of
`@librechat/documents` describes them. A picture to put on top follows directly
behind the first one in the body, and `overlayBytes` in the job says how long it
is. The answer is the new picture, with a header:

```
X-Extraction-Result: {"version":1,"operation":"picture.process","inputSha256":"…","facts":{…},"changed":true}
```

Text in an SVG is drawn with DejaVu, the font of LibreChat's own image.

If `changed` is `false`, the body is empty and the picture is the one that was
sent. `inputSha256` covers the whole body of the request.

A file that could not be read is answered with `{ "error": { "code": "…" } }`:

| Status | Codes |
|---|---|
| 400 | `INVALID_REQUEST` |
| 401 | `UNAUTHORIZED` |
| 413 | `INPUT_LIMIT`, `OUTPUT_LIMIT`, `DECOMPRESSION_LIMIT`, `STRUCTURE_LIMIT` |
| 422 | `INVALID_DOCUMENT`, `INVALID_PICTURE`, `ENCRYPTED_DOCUMENT`, `EMPTY_OUTPUT`, `UNSUPPORTED_FORMAT`, `RESOURCE_LIMIT` |
| 429 | `BUSY` |
| 503 | `UNAVAILABLE` |
| 504 | `DEADLINE` |

## Development

`npm test` runs the tests of the service, `npm run test:container` (needs
Docker) builds the image and tests it the way it is shipped, with and without
Landlock.

A fix in one of the programs is released in LibreChat as a new version of
`@librechat/documents`. Dependabot opens the update here, and its merge
publishes the new image.
