# Security Specification — AI Video Factory Firestore Rules

## Data Invariants
1. Every `Project` document in `/projects/{projectId}` is strictly owned by `ownerId == request.auth.uid` (verified Google Auth user).
2. Every `Segment` document in `/projects/{projectId}/segments/{segmentId}` belongs to an existing parent `Project` owned by `request.auth.uid` and has matching `ownerId == request.auth.uid`.
3. `createdAt` and `ownerId` are immutable after creation; `createdAt` / `updatedAt` must equal `request.time`.
4. All IDs match `^[a-zA-Z0-9_\-]+$` with length `<= 128`. All strings and arrays have strict upper size bounds.
5. `list` queries enforce `resource.data.ownerId == request.auth.uid` directly without `get()`/`exists()` calls.

## Dirty Dozen Test Payloads
1. Unauthenticated read/write to `/projects/{id}` -> DENIED
2. Unverified email user write to `/projects/{id}` -> DENIED
3. Create project with `ownerId != request.auth.uid` (identity spoofing) -> DENIED
4. Create project with extra ghost field `isAdmin: true` (shadow field) -> DENIED
5. Create project with `title` > 140 chars (resource poisoning) -> DENIED
6. Create project with client-forged `createdAt` != `request.time` -> DENIED
7. Update project modifying immutable `ownerId` or `createdAt` -> DENIED
8. Non-owner `get`, `update`, or `delete` on `/projects/{id}` -> DENIED
9. Blanket `list` query on `/projects` without `where('ownerId', '==', uid)` -> DENIED
10. Create segment under non-existent or unowned parent project -> DENIED
11. Create segment with `assets` or `chatLog` array exceeding max size -> DENIED
12. Read/write to any unknown path (`/{document=**}`) -> DENIED
