-- Drix TalentHub — Phase 8 migration (Code Playground). Run ONCE in Supabase SQL editor. Safe to re-run.
-- The feature itself stays OFF until an admin turns on "Code editor" in Admin → Settings
-- (settings key editor_enabled), so running this migration changes nothing for fellows by itself.

CREATE TABLE IF NOT EXISTS code_projects (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  fellow_id UUID NOT NULL REFERENCES fellows(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  html TEXT DEFAULT '',
  css TEXT DEFAULT '',
  js TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE code_projects DISABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_code_projects_fellow ON code_projects(fellow_id, updated_at DESC);
