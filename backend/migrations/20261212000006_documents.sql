-- Secure notes and encrypted files (docs/DOCUMENTS_SPEC.md section 4). Every blob is sealed
-- on the client. The server keeps envelopes, sizes, links and the object key, nothing more.

-- Notes are two sealed blobs like credentials. The version counter lets an edit refuse to
-- overwrite a change made on another device since it was read.
create table notes (
  id          uuid not null,
  user_id     uuid not null references users(id) on delete cascade,
  meta_ct     bytea not null check (octet_length(meta_ct) between 41 and 8192),
  secret_ct   bytea not null check (octet_length(secret_ct) between 41 and 32768),
  version     integer not null default 1 check (version >= 1),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (user_id, id)
);

-- One row per file. The content lives in object storage under object_key. size_bytes is the
-- ciphertext length the client declared, which reserves quota before any byte arrives and
-- must match the bytes received before the row becomes complete.
create table files (
  id             uuid not null,
  user_id        uuid not null references users(id) on delete cascade,
  credential_id  uuid,
  meta_ct        bytea not null check (octet_length(meta_ct) between 41 and 8192),
  wrapped_key    bytea not null check (octet_length(wrapped_key) = 73),
  object_key     text not null unique,
  size_bytes     bigint not null check (size_bytes >= 65578),
  state          text not null check (state in ('pending', 'uploading', 'uploaded', 'complete')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  completed_at   timestamptz,
  primary key (user_id, id),
  -- The key includes user_id, so a file can only be attached to its owner's credential.
  -- Deleting the credential deletes its attachments, and the trigger below queues the objects.
  constraint files_credential_fk foreign key (user_id, credential_id)
    references credentials (user_id, id) on delete cascade
);
create index files_credential_idx on files (user_id, credential_id) where credential_id is not null;
create index files_unfinished_idx on files (updated_at) where state <> 'complete';

-- Objects waiting to be removed from the bucket. No foreign key to users or files on purpose,
-- so a row outlives the account it came from until its object is really gone.
create table object_deletions (
  object_key       text primary key,
  attempts         integer not null default 0,
  next_attempt_at  timestamptz not null default now()
);
create index object_deletions_due_idx on object_deletions (next_attempt_at);

-- Every way a files row disappears (direct delete, credential or account cascade, an
-- operator's manual delete) queues its object in the same transaction, so no object can be
-- forgotten. TRUNCATE skips row triggers, which is why files must never be truncated.
create function files_enqueue_object_deletion() returns trigger language plpgsql as $$
begin
  insert into object_deletions (object_key) values (old.object_key) on conflict do nothing;
  return old;
end
$$;

create trigger files_enqueue_object_deletion after delete on files
  for each row execute function files_enqueue_object_deletion();
