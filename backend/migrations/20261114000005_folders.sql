-- Folders group credentials one level deep (decision 031). The name is a sealed blob the
-- server cannot read, and the client picks the id because it is bound into the AAD.
create table folders (
  id          uuid not null,
  user_id     uuid not null references users(id) on delete cascade,
  name_ct     bytea not null check (octet_length(name_ct) between 41 and 2048),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (user_id, id)
);

-- Null means the credential sits in no folder, which is where every existing row stays.
alter table credentials add column folder_id uuid;

-- The key includes user_id, so a credential can only ever point at a folder of its own owner.
-- A plain on delete set null would also null user_id, and limiting it to folder_id needs
-- PostgreSQL 15. The server clears folder_id itself before deleting a folder instead.
alter table credentials
  add constraint credentials_folder_fk foreign key (user_id, folder_id)
  references folders (user_id, id);

-- Serves clearing a folder and the foreign key check when a folder is deleted.
create index credentials_folder_idx on credentials (user_id, folder_id) where folder_id is not null;
