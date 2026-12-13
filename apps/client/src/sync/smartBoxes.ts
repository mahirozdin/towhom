// SPDX-License-Identifier: AGPL-3.0-only
// Production custom smart box source (P10.05, UX-07; docs/product/smart-boxes.md, ADR-0019, I-03, I-07): the client's
// only way to the backend's `/v1/smart-boxes` (P10.04) through the generated client. It builds the box definition
// (contracts/box-schema box-definition.v1) from what the user typed — a name and a natural-language description, one
// semantic label — and reads the backend's canonical definition back. A box is view state: creating, confirming,
// editing or deleting one moves, deletes and flags nothing at the provider (I-07); the decision model scores the
// description on the backend (I-02, I-05), never here.
import { ApiError, type ApiClient, type SmartBox, type SmartBoxPreview } from '../generated/api';
import { type BoxInput, checkBoxInput } from '../store/smartBoxes';

export type { BoxInput, BoxInputProblem } from '../store/smartBoxes';

/** The model cut-off the client sends with a new label. The contract example's value; [PROPOSED] until the
 *  calibration record (G-06) gives a measured one. An edit keeps the stored cut-off. */
export const DEFAULT_MIN_SCORE = 0.8;
export interface BoxLabel {
  label: string;
  minScore: number;
}

/** One of the caller's boxes as the UI shows it. `definition` is the parsed canonical definition (kept for edits). */
export interface SmartBoxView {
  id: string;
  name: string;
  version: number;
  status: SmartBox['status'];
  /** The semantic labels; the first is the description the user typed. */
  labels: BoxLabel[];
  definition: Readonly<Record<string, unknown>>;
}

export type BoxFailure = 'label_unusable' | 'invalid' | 'stale' | 'gone' | 'failed';

/** A refused or failed box request, by kind (the UI says which in EN/TR). */
export class SmartBoxError extends Error {
  readonly kind: BoxFailure;
  constructor(kind: BoxFailure, cause?: unknown) {
    super(`smart box: ${kind}`, cause === undefined ? undefined : { cause });
    this.name = 'SmartBoxError';
    this.kind = kind;
  }
}

/** A version-1 definition: one semantic label, no filters, newest first, `view_only`. */
export function buildDefinition(input: BoxInput, minScore = DEFAULT_MIN_SCORE): Record<string, unknown> {
  const problems = checkBoxInput(input);
  if (problems.length > 0) throw new SmartBoxError('invalid', problems.join(','));
  return {
    name: input.name.trim(),
    version: 1,
    semantic: [{ label: input.description.trim(), min_score: minScore }],
    action: 'view_only',
  };
}

/**
 * The definition of an edit (the correction step): version + 1, the new name and first label, everything else kept
 * (the stored cut-off, further labels, filters, sort).
 */
export function editDefinition(box: SmartBoxView, input: BoxInput): Record<string, unknown> {
  const problems = checkBoxInput(input);
  if (problems.length > 0) throw new SmartBoxError('invalid', problems.join(','));
  const [first, ...rest] = box.labels;
  return {
    ...box.definition,
    name: input.name.trim(),
    version: box.version + 1,
    semantic: [
      { label: input.description.trim(), min_score: first?.minScore ?? DEFAULT_MIN_SCORE },
      ...rest.map((l) => ({ label: l.label, min_score: l.minScore })),
    ],
  };
}

/** Reads a box the backend answered; a definition the client cannot read is `failed` (never guessed). */
export function readBox(box: SmartBox): SmartBoxView {
  let parsed: unknown;
  try {
    parsed = JSON.parse(box.definition);
  } catch (e) {
    throw new SmartBoxError('failed', e);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new SmartBoxError('failed');
  const definition = parsed as Record<string, unknown>;
  const semantic = Array.isArray(definition.semantic) ? definition.semantic : [];
  const labels: BoxLabel[] = [];
  for (const s of semantic) {
    const l = s as { label?: unknown; min_score?: unknown };
    if (typeof l.label !== 'string' || typeof l.min_score !== 'number') throw new SmartBoxError('failed');
    labels.push({ label: l.label, minScore: l.min_score });
  }
  if (labels.length === 0) throw new SmartBoxError('failed');
  return { id: box.id, name: box.name, version: box.version, status: box.status, labels, definition };
}

function failure(e: unknown): SmartBoxError {
  if (e instanceof SmartBoxError) return e;
  if (e instanceof ApiError) {
    if (e.code === 'invalid_policy') return new SmartBoxError(e.message === 'label_unusable' ? 'label_unusable' : 'invalid', e);
    if (e.code === 'conflict') return new SmartBoxError('stale', e);
    if (e.code === 'not_found') return new SmartBoxError('gone', e);
  }
  return new SmartBoxError('failed', e);
}

/** The custom-box operations the Smart boxes screen needs; every failure is a SmartBoxError. */
export interface SmartBoxSource {
  list(): Promise<SmartBoxView[]>;
  create(input: BoxInput): Promise<SmartBoxView>;
  /** The correction step: a new name/description as version + 1 (a stale version is `stale`). */
  edit(box: SmartBoxView, input: BoxInput): Promise<SmartBoxView>;
  /** Explicit confirmation after the preview: the draft becomes active. */
  confirm(box: SmartBoxView): Promise<SmartBoxView>;
  /** Deletes the box only; its mail stays where it is. */
  remove(box: SmartBoxView): Promise<void>;
  preview(boxId: string): Promise<SmartBoxPreview>;
}

export type SmartBoxApi = Pick<ApiClient, 'listSmartBoxes' | 'createSmartBox' | 'updateSmartBox' | 'deleteSmartBox' | 'previewSmartBox'>;

export interface SmartBoxSourceOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function createSmartBoxSource(api: SmartBoxApi, o: SmartBoxSourceOptions = {}): SmartBoxSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      throw failure(e);
    }
  };
  return {
    list: () => guard(async () => (await api.listSmartBoxes(org)).boxes.map(readBox)),
    create: (input) => guard(async () => readBox(await api.createSmartBox({
      ...org, idempotencyKey: newKey(), body: { definition: JSON.stringify(buildDefinition(input)) },
    }))),
    edit: (box, input) => guard(async () => readBox(await api.updateSmartBox({
      ...org, boxId: box.id, idempotencyKey: newKey(), body: { definition: JSON.stringify(editDefinition(box, input)) },
    }))),
    confirm: (box) => guard(async () => readBox(await api.updateSmartBox({
      ...org, boxId: box.id, idempotencyKey: newKey(), body: { confirm: true },
    }))),
    remove: (box) => guard(async () => {
      await api.deleteSmartBox({ ...org, boxId: box.id, idempotencyKey: newKey() });
    }),
    preview: (boxId) => guard(() => api.previewSmartBox({ ...org, boxId })),
  };
}
