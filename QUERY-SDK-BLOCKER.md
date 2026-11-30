# Production SDK compatibility

Production source delivery `46479007589` compares `bd572e8a74bbdba57a475eaf492b576b053b3045` with `56095c291c3aa409122b5bcea43c8580f5ccd56e`. Its committed and generated specifications have the same 46 changes and no drift.

## Unchanged production pin: 2.1.2

These production branches retain the exact released SDK 2.1.2 development dependency, existing lockfiles and committed vendor bytes. The 46-pointer event does not require a dependency upgrade for an active coding-host caller. SDK 2.1.8 was tested only as scratch compatibility evidence, not shipped.

The committed TypeScript SDK 2.1.2 retains native multipart `app_knowledge` ingestion, which `HydraClient.uploadKnowledge()` uses for workspace synchronization. Memory capture continues to use the separate `memories` field. Neither path migrates to unified ingestion.

SDK 2.1.2 omits `include_table_sql` and `table_limit` from its query serializer, so the existing per-request table-option transport bridge remains necessary. It only amends SDK-serialized query JSON; the SDK still owns authentication, API version, abort signals and response/error handling. Concurrent real-wire regression tests retain false/zero values and case-distinct table record keys.

The SDK passes the split `graph` and `forceful_relations` response extensions through as unknown fields. The hand-owned normalizer retains them as `graph` and `forcefulRelations`, including declared `via` provenance, with structured credential redaction. Opaque metadata and relation `properties` keys retain their spelling. The existing legacy context and host rendering behavior remains unchanged when these roots are absent.

## Blocked upgrade: 2.1.9

The released SDK 2.1.9 adds native table options, typed graph/forceful roots and opaque relation properties, but removes both `IngestContextRequest.appKnowledge` and the actual `app_knowledge` multipart append. A synthetic call with database, collection, type=knowledge and appKnowledge sends only the scope/type fields; the workspace content is absent. Adding a TypeScript field cannot fix that wire drop.

Do not upgrade to 2.1.9 or remove the table bridge until a released SDK preserves the required split-ingestion payload as well as the newer query fields. No new legacy app-knowledge transport bridge is introduced.

## This event's caller impact

The inspect parameter change only adds expiry bounds and documents the existing content/url/both enum; production callers do not introduce new expiry or ACL inputs. Existing inspect/status wrappers preserve structured HTTP failures, upgrade guidance and unknown-source errored results. Database DELETE accepts the documented 202 cleanup envelope.

Instructions envelopes, connector credentials/catalog/health and webhook/feedback changes have no coding-host caller. Collection counts, delivery examples and organization-scope descriptions do not authorize new tools or request routes. Optional graph entity IDs require no migration: named entities remain valid. Offline regression tests cover actual wrapper wire behavior; live integration tests are not run.

The main merge preserves owner chunk rendering and its stored-text/cut-marker guarantees whenever chunks exist. Redacted server prompts remain available in normalized results and render as the no-chunk fallback. The original production prompt regression is unchanged; a new red-to-green regression covers the chunk/prompt conflict.
