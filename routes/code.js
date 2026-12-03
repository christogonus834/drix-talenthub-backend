// routes/code.js — fellows' code playground projects (HTML/CSS/JS), plus read-only review access
// for the fellow's own mentor and for admins.
//
// Security model (this file's part of it):
//  * Fellow code is only ever STORED here, never executed on the server. It runs in the browser,
//    inside a locked-down sandboxed iframe (see frontend/js/sandbox.js).
//  * Everything is behind an admin switch (settings key editor_enabled, default OFF).
//  * Fellows can only touch their own projects; a mentor can only read projects belonging to
//    their own mentees; admins can read any. Anything else returns 404 (not 403 — the frontend's
//    api helper treats 401/403 as "session expired" and would log the person out, and 404 also
//    avoids confirming that a given project id exists).
//  * Size limits on every pane and in total, and a cap on projects per fellow.
const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { authMiddleware, adminMiddleware, mentorMiddleware } = require('../middleware/auth');
const { getSettings, cleanText, isUuid } = require('../services/util');

const MAX_PANE_CHARS = 100000;   // per html/css/js pane
const MAX_TOTAL_CHARS = 250000;  // all three panes together
const MAX_PROJECTS = 30;         // per fellow
const PANES = ['html', 'css', 'js'];

async function flags() {
  const s = await getSettings();
  return { enabled: s.editor_enabled === 'true', allow_network: s.editor_allow_network === 'true' };
}

// Pure validation — returns { error } or { fields }. `partial` = update (fields optional).
function validateProject(body, { partial = false } = {}) {
  const fields = {};
  if (!partial || body?.title !== undefined) {
    const title = cleanText(body?.title, 120);
    if (!title) return { error: 'Give your project a title.' };
    fields.title = title;
  }
  let total = 0;
  for (const p of PANES) {
    if (body?.[p] === undefined) { if (!partial) fields[p] = ''; continue; }
    if (typeof body[p] !== 'string') return { error: `The ${p.toUpperCase()} code must be text.` };
    if (body[p].length > MAX_PANE_CHARS) return { error: `The ${p.toUpperCase()} code is too long (max ${MAX_PANE_CHARS.toLocaleString()} characters).` };
    fields[p] = body[p];
    total += body[p].length;
  }
  if (total > MAX_TOTAL_CHARS) return { error: `Your project is too large (max ${MAX_TOTAL_CHARS.toLocaleString()} characters in total).` };
  return { fields };
}

const DISABLED = { error: 'The code editor is currently turned off by an admin.', disabled: true };
const NOT_FOUND = { error: 'Project not found.' };

// ── Static paths first (see ordering note: '/:id' below would otherwise swallow them) ──
router.get('/config', authMiddleware, async (req, res) => {
  try { res.json(await flags()); } catch (e) { res.status(500).json({ error: 'Failed to load editor settings.' }); }
});

// Review: admin (any project) and mentor (own mentees only)
router.get('/review/admin/:id', adminMiddleware, async (req, res) => {
  try {
    if (!isUuid(req.params.id)) return res.status(404).json(NOT_FOUND);
    const { data } = await supabase.from('code_projects')
      .select('id, title, html, css, js, updated_at, fellows(full_name)').eq('id', req.params.id).maybeSingle();
    if (!data) return res.status(404).json(NOT_FOUND);
    res.json({ project: data, ...(await flags()) });
  } catch (e) { res.status(500).json({ error: 'Failed to load project.' }); }
});

router.get('/review/mentor/:id', mentorMiddleware, async (req, res) => {
  try {
    if (!isUuid(req.params.id)) return res.status(404).json(NOT_FOUND);
    const { data } = await supabase.from('code_projects')
      .select('id, title, html, css, js, updated_at, fellows(full_name, mentor_id)').eq('id', req.params.id).maybeSingle();
    if (!data || data.fellows?.mentor_id !== req.mentor.id) return res.status(404).json(NOT_FOUND);
    delete data.fellows.mentor_id; // no need to send it back
    res.json({ project: data, ...(await flags()) });
  } catch (e) { res.status(500).json({ error: 'Failed to load project.' }); }
});

// ── Fellow: own projects ──
router.get('/', authMiddleware, async (req, res) => {
  try {
    const f = await flags();
    if (!f.enabled) return res.json({ disabled: true, projects: [] });
    const { data } = await supabase.from('code_projects').select('id, title, updated_at')
      .eq('fellow_id', req.user.id).order('updated_at', { ascending: false });
    res.json({ projects: data || [] });
  } catch (e) { res.status(500).json({ error: 'Failed to load projects.' }); }
});

router.post('/', authMiddleware, async (req, res) => {
  try {
    if (!(await flags()).enabled) return res.status(503).json(DISABLED);
    const v = validateProject(req.body);
    if (v.error) return res.status(400).json({ error: v.error });

    const { count } = await supabase.from('code_projects').select('id', { count: 'exact', head: true }).eq('fellow_id', req.user.id);
    if ((count || 0) >= MAX_PROJECTS) return res.status(400).json({ error: `You can keep up to ${MAX_PROJECTS} projects. Delete one you no longer need first.` });

    const { data, error } = await supabase.from('code_projects').insert({ fellow_id: req.user.id, ...v.fields }).select('id, title, updated_at').single();
    if (error) throw error;
    res.json({ success: true, project: data });
  } catch (e) { console.error('Code project create error:', e.message); res.status(500).json({ error: 'Failed to save project.' }); }
});

router.get('/:id', authMiddleware, async (req, res) => {
  try {
    if (!(await flags()).enabled) return res.status(503).json(DISABLED);
    if (!isUuid(req.params.id)) return res.status(404).json(NOT_FOUND);
    const { data } = await supabase.from('code_projects').select('id, title, html, css, js, updated_at')
      .eq('id', req.params.id).eq('fellow_id', req.user.id).maybeSingle();
    if (!data) return res.status(404).json(NOT_FOUND);
    res.json({ project: data });
  } catch (e) { res.status(500).json({ error: 'Failed to load project.' }); }
});

router.patch('/:id', authMiddleware, async (req, res) => {
  try {
    if (!(await flags()).enabled) return res.status(503).json(DISABLED);
    if (!isUuid(req.params.id)) return res.status(404).json(NOT_FOUND);
    const v = validateProject(req.body, { partial: true });
    if (v.error) return res.status(400).json({ error: v.error });
    if (!Object.keys(v.fields).length) return res.status(400).json({ error: 'Nothing to save.' });

    const { data, error } = await supabase.from('code_projects')
      .update({ ...v.fields, updated_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('fellow_id', req.user.id).select('id, title, updated_at').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json(NOT_FOUND);
    res.json({ success: true, project: data });
  } catch (e) { console.error('Code project update error:', e.message); res.status(500).json({ error: 'Failed to save project.' }); }
});

router.delete('/:id', authMiddleware, async (req, res) => {
  try {
    if (!isUuid(req.params.id)) return res.status(404).json(NOT_FOUND);
    await supabase.from('code_projects').delete().eq('id', req.params.id).eq('fellow_id', req.user.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to delete project.' }); }
});

module.exports = router;
module.exports._test = { validateProject, MAX_PANE_CHARS, MAX_TOTAL_CHARS };
