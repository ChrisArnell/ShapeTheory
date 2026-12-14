-- Turn on row-level security for the shared catalog tables.
--
-- Before this migration, RLS was off on content, content_shapes and dimensions,
-- so the policies already written for them were ignored and anyone holding the
-- public anon key could insert, change or delete rows.
--
-- What the app does with these tables (all from the browser, as the signed-in user):
--   dimensions      read only (getDimensions, getDimensionNames, taste-bud functions)
--   content         read (search, history, predictions joins);
--                   insert a new title (findOrCreateContent, addContent);
--                   update external_id / external_source / year on a title it
--                   matched (findOrCreateContent)
--   content_shapes  not used by the app (table is empty)
--
-- After this migration:
--   everyone can still read all three tables;
--   signed-in users can add content and fill in its external id, source and year;
--   nobody using the public keys can rename or delete content, write dimensions,
--   or write content_shapes. The service role (dashboard, SQL editor, server
--   routes using SUPABASE_SERVICE_ROLE_KEY) is not affected by RLS.

-- dimensions: public read, no writes from the app
alter table public.dimensions enable row level security;

-- content_shapes: public read, no writes from the app
drop policy if exists "Authenticated can insert content shapes" on public.content_shapes;
alter table public.content_shapes enable row level security;

-- content: public read, signed-in insert, signed-in update of the id columns only
drop policy if exists "Authenticated users can insert content" on public.content; -- duplicate of the policy below
drop policy if exists "Authenticated can update content" on public.content;

create policy "Authenticated can update content ids"
  on public.content for update
  to authenticated
  using (true)
  with check (true);

-- Column-level limit: the only update the app makes is to these three columns.
revoke update on public.content from anon, authenticated;
grant update (external_id, external_source, year) on public.content to authenticated;

alter table public.content enable row level security;
