/**
 * Cloud rendering. A job is created with the layout, its options and a list
 * of the files it uses; the client uploads each file, then starts the job.
 * A worker renders it in headless Chrome with the editor's own export code.
 * Uploaded files are deleted when the job ends; the output is kept for
 * RENDER_OUTPUT_DAYS.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { user } from '../db/auth-schema.js';
import { project, renderJob, renderMedia } from '../db/schema.js';
import { requireCaller } from '../lib/caller.js';
import { newId } from '../lib/ids.js';
import { fail, problems } from '../lib/problem.js';
import { iso, json, router, secured } from '../lib/router.js';
import { storage } from '../lib/storage.js';
import { CreateRender, IdParam, ProjectData, RenderJob, RenderOptions, RenderUpload } from '../schemas.js';

export const renders = router();
renders.use('/renders/*', requireCaller); // also matches '/renders'

type Job = typeof renderJob.$inferSelect;
type Spec = { name: string; data: z.infer<typeof ProjectData>; options: z.infer<typeof RenderOptions> };
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockOwn(tx: Transaction, id: string, userId: string) {
  const [job] = await tx.select().from(renderJob).where(and(eq(renderJob.id, id), eq(renderJob.userId, userId))).for('update');
  if (!job) fail(404, 'No render with that id in this account.');
  return job;
}

/** Jobs that count against the month's minutes: anything not cancelled or failed. */
const COUNTED = ['awaiting_upload', 'queued', 'running', 'done', 'expired'];

export async function renderSecondsThisMonth(userId: string, executor: Pick<typeof db, 'select'> = db) {
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const [row] = await executor.select({ s: sql<number>`coalesce(sum(${renderJob.durationSeconds}), 0)::int` }).from(renderJob)
    .where(and(eq(renderJob.userId, userId), gte(renderJob.createdAt, monthStart), inArray(renderJob.status, COUNTED)));
  return row.s;
}

async function view(job: Job) {
  const uploads = await db.select().from(renderMedia).where(eq(renderMedia.jobId, job.id));
  const spec = job.spec as Spec;
  return {
    id: job.id, status: job.status as z.infer<typeof RenderJob>['status'], progress: job.progress, name: spec.name,
    options: spec.options, durationSeconds: job.durationSeconds, error: job.error,
    uploads: uploads.map((u) => ({ mediaId: u.mediaId, kind: u.kind as z.infer<typeof RenderUpload>['kind'], name: u.name, size: u.size, uploaded: u.uploaded })),
    outputBytes: job.outputBytes, createdAt: iso(job.createdAt)!, finishedAt: iso(job.finishedAt), expiresAt: iso(job.expiresAt),
  };
}

async function own(id: string, userId: string) {
  const job = await db.query.renderJob.findFirst({ where: and(eq(renderJob.id, id), eq(renderJob.userId, userId)) });
  if (!job) fail(404, 'No render with that id in this account.');
  return job;
}

/** The editor's particle slider stops at 600. */
const MAX_PARTICLES = 5000;

/** Asset ids a layout refers to: the song, layer files and uploaded fonts ("vz-<id>" families). */
function referencedIds(data: z.infer<typeof ProjectData>) {
  const ids = new Set<string>();
  if (data.audioAssetId) ids.add(data.audioAssetId);
  for (const l of data.layers) {
    const props = (l as { props?: { assetId?: string | null; font?: unknown } }).props;
    if (props?.assetId) ids.add(props.assetId);
    // Layer props aren't validated, so `font` can be anything.
    if (typeof props?.font === 'string' && props.font.startsWith('vz-')) ids.add(props.font.slice(3));
  }
  return ids;
}

renders.openapi(createRoute({
  method: 'post', path: '/renders', tags: ['Rendering'], security: secured,
  summary: 'Create a render job',
  description: 'Returns the job with the files to upload. Upload each with PUT /v1/renders/{id}/media/{mediaId}, then POST /v1/renders/{id}/start. Counts against the plan\'s monthly render minutes from creation; cancelled and failed jobs are refunded.',
  request: { body: { content: { 'application/json': { schema: CreateRender } }, required: true } },
  responses: { 201: json(RenderJob, 'The job, awaiting uploads'), ...problems(401, 403, 404, 422, 429) },
}), async (c) => {
  const body = c.req.valid('json');
  const { userId, apiKeyId, plan, planName } = c.get('caller');
  if (plan.renderMinutesPerMonth <= 0) fail(403, `Cloud rendering isn't included in the ${planName} plan.`);

  let data = body.data, name = data?.name ?? 'Render';
  if (body.projectId) {
    const p = await db.query.project.findFirst({ where: and(eq(project.id, body.projectId), eq(project.userId, userId)) });
    if (!p) fail(404, 'No project with that id in this account.');
    data = p.data as z.infer<typeof ProjectData>;
    name = p.name;
  }
  const o = body.options;
  const seconds = Math.ceil(o.end - o.start);
  if (o.shortSide > plan.renderMaxShortSide) fail(403, `Your plan renders up to ${plan.renderMaxShortSide}p.`);
  if (seconds > plan.renderMaxSeconds) fail(403, `Your plan renders up to ${Math.floor(plan.renderMaxSeconds / 60)} minutes per video.`);
  // Particles are drawn one at a time in every frame, so an absurd count would hang the render worker.
  if (data!.layers.some((l) => l.type === 'particles' && Number((l as { props?: { count?: unknown } }).props?.count) > MAX_PARTICLES)) {
    fail(422, `A particles layer can have up to ${MAX_PARTICLES} particles.`);
  }
  // Only files the layout actually uses are uploaded; every one it uses must be listed.
  const needed = referencedIds(data!);
  const media = body.media.filter((m) => needed.has(m.id));
  const missing = [...needed].filter((id) => !media.some((m) => m.id === id));
  if (missing.length) fail(422, `The layout uses files not listed in media: ${missing.join(', ')}.`);
  const total = media.reduce((s, m) => s + m.size, 0);
  if (total > plan.renderMaxUploadBytes) fail(403, `These files total ${Math.round(total / 1e6)} MB; your plan allows ${Math.round(plan.renderMaxUploadBytes / 1e6)} MB per render.`);

  const id = newId('rnd');
  const spec: Spec = { name, data: data!, options: o };
  const job = await db.transaction(async (tx) => {
    // Serialize reservations for this account, including across API processes.
    const [owner] = await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for('update');
    if (!owner) fail(401);
    const used = await renderSecondsThisMonth(userId, tx);
    if (used + seconds > plan.renderMinutesPerMonth * 60) {
      fail(403, `This render needs ${seconds} s; ${Math.max(0, plan.renderMinutesPerMonth * 60 - used)} s of this month's ${plan.renderMinutesPerMonth} minutes are left.`);
    }
    const [{ active }] = await tx.select({ active: sql<number>`count(*)::int` }).from(renderJob)
      .where(and(eq(renderJob.userId, userId), inArray(renderJob.status, ['awaiting_upload', 'queued', 'running'])));
    if (active >= 3) fail(429, 'You have 3 renders in progress. Wait for one to finish or cancel it.');
    const [j] = await tx.insert(renderJob).values({ id, userId, apiKeyId, spec, durationSeconds: seconds }).returning();
    if (media.length) await tx.insert(renderMedia).values(media.map((m) => ({ jobId: id, mediaId: m.id, kind: m.kind, name: m.name, mime: m.mime, size: m.size })));
    return j;
  });
  return c.json(await view(job), 201);
});

renders.openapi(createRoute({
  method: 'put', path: '/renders/{id}/media/{mediaId}', tags: ['Rendering'], security: secured,
  summary: 'Upload one of the job\'s files, whole or in chunks',
  description: 'Send the raw bytes. For large files, send consecutive chunks with `offset` set to the bytes already sent (the `Upload-Offset` response header). Chunks must be under 100 MB when the API is behind Cloudflare. A mismatched offset returns 409 with the current `Upload-Offset`; offset 0 starts the file over.',
  request: {
    params: IdParam.extend({ mediaId: z.string().min(1).max(64).openapi({ param: { name: 'mediaId', in: 'path' } }) }),
    query: z.object({ offset: z.coerce.number().int().min(0).default(0) }),
    body: { content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } }, required: true },
  },
  responses: { 204: { description: 'Stored. `Upload-Offset` is the bytes received so far; the file is complete when it equals the declared size.' }, ...problems(401, 404, 409, 413, 422, 429) },
}), async (c) => {
  const { id, mediaId } = c.req.valid('param');
  const { offset } = c.req.valid('query');
  if (!c.req.raw.body) fail(422, 'Send the file as the request body.');
  const body = c.req.raw.body;
  const userId = c.get('caller').userId;
  const key = `${id}/media-${mediaId}`;
  const where = and(eq(renderMedia.jobId, id), eq(renderMedia.mediaId, mediaId));
  const uploadable = (status: string) => {
    if (status !== 'awaiting_upload') fail(409, `The job is ${status}; files can only be uploaded before it starts.`);
  };
  const checkOffset = async () => {
    if (offset === 0) return;
    const have = await storage.size(key);
    if (have !== offset) fail(409, `This file has ${have} bytes so far; send the next chunk with offset=${have}.`, { 'Upload-Offset': String(have) });
  };

  // Check first, without holding a connection while the body streams in.
  uploadable((await own(id, userId)).status);
  const m = await db.query.renderMedia.findFirst({ where });
  if (!m) fail(404, 'This job has no file with that id.');
  await checkOffset();
  let staged: { part: string };
  try {
    staged = await storage.stage(key, body, m.size - offset);
  } catch {
    // The stored file is untouched, so an earlier complete upload stays complete.
    fail(413, 'The upload failed or exceeded its declared size.');
  }

  // Then a short transaction: the job row lock orders concurrent chunks, cancellation and cleanup.
  const total = await db.transaction(async (tx) => {
    uploadable((await lockOwn(tx, id, userId)).status);
    await checkOffset();
    const size = await storage.commit(staged.part, key, offset > 0);
    await tx.update(renderMedia).set({ uploaded: size === m.size }).where(where);
    return size;
  }).catch(async (error: unknown) => {
    await storage.discard(staged.part);
    throw error;
  });
  return c.body(null, 204, { 'Upload-Offset': String(total) });
});

renders.openapi(createRoute({
  method: 'post', path: '/renders/{id}/start', tags: ['Rendering'], security: secured,
  summary: 'Queue the job once every file is uploaded',
  request: { params: IdParam },
  responses: { 200: json(RenderJob, 'The queued job'), ...problems(401, 404, 409, 429) },
}), async (c) => {
  const { id } = c.req.valid('param');
  const queued = await db.transaction(async (tx) => {
    const job = await lockOwn(tx, id, c.get('caller').userId);
    if (job.status !== 'awaiting_upload') fail(409, `The job is already ${job.status}.`);
    const unmarked = await tx.select().from(renderMedia).where(and(eq(renderMedia.jobId, id), eq(renderMedia.uploaded, false)));
    const pending: typeof unmarked = [];
    for (const m of unmarked) {
      // A chunk can reach the disk and then fail to be recorded; the file itself says whether it is complete.
      if (await storage.size(`${id}/media-${m.mediaId}`) !== m.size) pending.push(m);
      else await tx.update(renderMedia).set({ uploaded: true }).where(and(eq(renderMedia.jobId, id), eq(renderMedia.mediaId, m.mediaId)));
    }
    if (pending.length) fail(409, `Still waiting for: ${pending.map((p) => p.name).join(', ')}.`);
    const [queued] = await tx.update(renderJob).set({ status: 'queued' }).where(eq(renderJob.id, id)).returning();
    return queued;
  });
  return c.json(await view(queued), 200);
});

renders.openapi(createRoute({
  method: 'get', path: '/renders', tags: ['Rendering'], security: secured, summary: 'Your 50 most recent render jobs',
  responses: { 200: json(z.array(RenderJob), 'Jobs, newest first'), ...problems(401, 429) },
}), async (c) => {
  const jobs = await db.select().from(renderJob).where(eq(renderJob.userId, c.get('caller').userId)).orderBy(desc(renderJob.createdAt)).limit(50);
  return c.json(await Promise.all(jobs.map(view)), 200);
});

renders.openapi(createRoute({
  method: 'get', path: '/renders/{id}', tags: ['Rendering'], security: secured, summary: 'A render job\'s status and progress',
  request: { params: IdParam },
  responses: { 200: json(RenderJob, 'The job'), ...problems(401, 404, 429) },
}), async (c) => c.json(await view(await own(c.req.valid('param').id, c.get('caller').userId)), 200));

renders.openapi(createRoute({
  method: 'get', path: '/renders/{id}/output', tags: ['Rendering'], security: secured, summary: 'Download the finished MP4',
  request: { params: IdParam },
  responses: { 200: { description: 'The video', content: { 'video/mp4': { schema: z.string().openapi({ format: 'binary' }) } } }, ...problems(401, 404, 409, 429) },
}), async (c) => {
  const job = await own(c.req.valid('param').id, c.get('caller').userId);
  if (job.status !== 'done') fail(409, job.status === 'expired' ? 'This render has expired and was deleted.' : `The job is ${job.status}.`);
  const file = (job.spec as Spec).name.replace(/[^\w\- ]+/g, '').trim() || 'undertow';
  const headers = {
    'content-type': 'video/mp4', 'content-length': String(job.outputBytes ?? ''),
    'content-disposition': `attachment; filename="${file}-${(job.spec as Spec).options.aspect}.mp4"`,
  };
  // Hono answers HEAD with this handler and drops the body, which would leave the file open.
  if (c.req.method === 'HEAD') return c.body(null, 200, headers);
  return c.body(storage.read(`${job.id}/output.mp4`), 200, headers);
});

renders.openapi(createRoute({
  method: 'delete', path: '/renders/{id}', tags: ['Rendering'], security: secured,
  summary: 'Cancel a render, or delete a finished one and its output',
  description: 'Cancelling refunds the job\'s minutes. Deleting a finished render removes the output but keeps its minutes counted.',
  request: { params: IdParam },
  responses: { 204: { description: 'Cancelled or deleted' }, ...problems(401, 404, 429) },
}), async (c) => {
  await db.transaction(async (tx) => {
    const job = await lockOwn(tx, c.req.valid('param').id, c.get('caller').userId);
    if (['awaiting_upload', 'queued', 'running'].includes(job.status)) {
      await tx.update(renderJob).set({ status: 'cancelled', finishedAt: new Date(), tokenHash: null }).where(eq(renderJob.id, job.id));
    } else {
      await tx.update(renderJob).set({ status: job.status === 'done' ? 'expired' : job.status, outputBytes: null }).where(eq(renderJob.id, job.id));
    }
    await storage.removeJob(job.id);
  });
  return c.body(null, 204);
});
