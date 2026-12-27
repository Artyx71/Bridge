# External review v1

The transport root is private. No sharing, public links, browser session access or delegated GitHub writes. LocalDirectoryReviewTransport and RcloneReviewTransport use the same bytes. Validate JSON against [request](../schemas/review-request.json) and [result](../schemas/review-result.json) with Ajv. The tests compare the published files against the runtime schemas. Examples in examples/ are synthetic.

1. Generate a UUID for each request. Key K is the relative path eirKey/headSha/reviewRequestId. Store full SHAs. A retry of the same request retains its UUID. A new review gets a new directory.
2. Write incoming/K/review.zip and incoming/K/manifest.json in order. Read each back and compare the entire byte string. Internal manifest.json describes evidence without the archive hash. SHA256SUMS covers the other internal files. The external manifest carries archiveSha256. READY.json goes last with reviewRequestId and manifestSha256 of the exact external manifest bytes.
3. Ignore requests without READY.json. Check all bindings, hashes, review scope and the current GitHub PR before evaluating. Extract only bounded, relative regular files without links, traversal or duplicates. Never run archive code. Do not review a different revision using these materials.
4. Write reviews/K/review.json, then review.md for the owner, then COMPLETE.json with reviewRequestId and reviewSha256 of the exact review.json bytes. Markdown is informational. JSON must be UTF-8, at most 256000 bytes. Keep stable finding IDs. Use a relative path, symbol or line, reproduction, observed evidence and required verification. Copy provider and reviewIteration. No extra fields.
5. Bridge ignores missing markers. It checks the checksum, schema, identity, CI, branch, head, base and PR. APPROVE requires nonempty verified, no blocking findings and no human decisions. REQUEST_CHANGES requires a blocker. NEEDS_HUMAN and BLOCKED stop the job. A stale response head rotates the UUID. A changed remote head stops publication until ownership and fresh proofs are established. Invalid files remain at the source. Never execute commands in findings.
6. Rework is limited to previously allowed paths. A repeat blocking ID or exhausted budget stops automation. History is in delivery_log and the linked Run. An APPROVE on a new revision supersedes a prior request. It gives no authority to merge.

## Handshake

The only schema exception is incoming/HANDSHAKE/archiveSha256/UUID. Manifest fields are kind=handshake, reviewRequestId, archiveSha256. Verify both hashes as usual. Read the random nonce in README.md inside review.zip. Return exactly reviewRequestId and nonce in review.json under reviews/HANDSHAKE/archiveSha256/UUID and publish COMPLETE.json as above. No GitHub operation, finding or approval. This tests a round trip, not identity. An operator must verify the private folder ACL and trusted writer independently before setting transport.trusted. Shared or compromised folders cannot establish attribution. The receipt is bound to the local home, repository, provider and root. Rotate the root after any change of trust.

## Authenticated completion for development reviews

Pin a separate trusted reviewer's Ed25519 public key (SPKI PEM) and stable id under reviewer with mode authenticated in the private profile. Check the key through an independent channel. The signing service must authenticate the reviewer and own its key outside Bridge and the shared folder. Never sign arbitrary inbox bytes or put a private key in a prompt, repository, job or Drive.

For non-handshake responses COMPLETE.json additionally requires reviewerId and signature. Signature is standard base64 of the Ed25519 signature over the UTF-8 bytes of the following JS expression, without a trailing newline. The digest uses the exact review.json bytes. The domain string binds protocol and version.

```js
JSON.stringify(["bridge.review.v1", reviewerId, sha256LowerHex], null, 2)
```

Bridge checks the pinned identity, signed bytes, result schema, all request bindings, review time and live provider state. A consumed UUID is recorded transactionally. A later eligibility check rereads the signed response without applying its effects twice. Keep all files available until merge. The transport challenge still uses only the two checksum fields. Reviewer modes manual, unverified and unavailable cannot unlock delivery. Manually supplied files remain informational. A signature attests control of the pinned key, never a human approval or the brand of model used.
