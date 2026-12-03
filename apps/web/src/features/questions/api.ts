import { apiFetch } from '../../shared/api/client';
import type {
  DepartmentRef,
  HistoryItem,
  Question,
  QuestionPage,
  TagCategory,
} from '../../shared/api/types';
import { toApiQuery, type Filters } from './filters';

export const listQuestions = (f: Filters, signal?: AbortSignal) =>
  apiFetch<QuestionPage>(`/questions?${toApiQuery(f)}`, { signal });

export const getQuestion = (id: string, signal?: AbortSignal) =>
  apiFetch<{ question: Question }>(`/questions/${id}`, { signal }).then((r) => r.question);

export const getHistory = (id: string, signal?: AbortSignal) =>
  apiFetch<{ items: HistoryItem[] }>(`/questions/${id}/history`, { signal }).then((r) => r.items);

export const listTags = (signal?: AbortSignal, forFilter = false) =>
  apiFetch<{ categories: TagCategory[] }>(forFilter ? '/tags?for=filter' : '/tags', {
    signal,
  }).then((r) => r.categories);

export const listMyDepartments = (signal?: AbortSignal) =>
  apiFetch<{ items: DepartmentRef[] }>('/departments', { signal }).then((r) => r.items);

export interface QuestionInput {
  text: string;
  answerNotes: string;
  tags: string[];
  departmentId?: string | undefined;
  confirmNotDuplicate?: boolean;
}

export const createQuestion = (body: QuestionInput, idempotencyKey?: string) =>
  apiFetch<{ question: Question }>('/questions', { method: 'POST', body, idempotencyKey }).then(
    (r) => r.question,
  );

export const deleteQuestion = (id: string) =>
  apiFetch<void>(`/questions/${id}`, { method: 'DELETE' });

export const reviewQuestion = (
  id: string,
  body: { decision: 'APPROVED' | 'REJECTED'; note: string },
  idempotencyKey?: string,
) =>
  apiFetch<{ question: Question }>(`/questions/${id}/review`, {
    method: 'POST',
    body,
    idempotencyKey,
  }).then((r) => r.question);

export const updateQuestion = (
  id: string,
  body: Pick<QuestionInput, 'text' | 'answerNotes' | 'tags'> & {
    expectedUpdatedAt?: string;
    confirmNotDuplicate?: boolean;
  },
) =>
  apiFetch<{ question: Question }>(`/questions/${id}`, { method: 'PATCH', body }).then(
    (r) => r.question,
  );

export interface Summary {
  toReview: number;
  mine: { pending: number; rejected: number; approved: number };
}
export const getSummary = (signal?: AbortSignal) =>
  apiFetch<Summary>('/questions/summary', { signal });
