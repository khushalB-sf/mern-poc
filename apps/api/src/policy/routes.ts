/**
 * Every route declares who may reach it, here, next to the rules (T-34). A test fails if a route is added
 * without an entry, or an entry names a route that no longer exists, so a new route cannot ship undeclared.
 *
 *   public             no sign-in needed (health, docs, the sign-in endpoints, which check their own credentials)
 *   session            any signed-in user; shows only what belongs to that user or is the same for everyone
 *   department-list    a collection, filtered to the departments the caller may see (the SQL in the repository)
 *   department-item    one question by id: invisible is 404, exactly like a question that does not exist
 *   department-create  needs the role gate, and a granted department when one is given
 *   owner              a record that belongs to the caller (an API key): someone else's is "not found"; an admin may act on any
 *   admin              administrators only (the `admin` gate)
 *
 * The keys are "METHOD path" with `:id` for any id and `:slug` for a tag-category slug.
 */
export type Access =
  | 'public'
  | 'session'
  | 'department-list'
  | 'department-item'
  | 'department-create'
  | 'owner'
  | 'admin';

export const ROUTE_ACCESS: Record<string, Access> = {
  'GET /api/health': 'public',
  'GET /api/health/live': 'public',
  'GET /api/health/ready': 'public',
  'GET /api/metrics': 'public',
  'GET /api/openapi.json': 'public',
  'GET /api/docs': 'public',
  'GET /api/docs/init.js': 'public',
  'POST /api/auth/login': 'public',
  'POST /api/auth/refresh': 'public',
  'POST /api/auth/logout': 'public',
  'POST /api/auth/register': 'public',
  'POST /api/auth/verify-email': 'public',
  'POST /api/auth/resend-verification': 'public',
  'GET /api/auth/me': 'session',
  'GET /api/tags': 'session',
  'GET /api/departments': 'department-list',
  'GET /api/questions': 'department-list',
  'GET /api/questions/summary': 'department-list',
  'GET /api/notifications': 'session',
  'POST /api/notifications/read': 'session',
  'GET /api/questions/:id': 'department-item',
  'GET /api/questions/:id/history': 'department-item',
  'POST /api/questions': 'department-create',
  'PATCH /api/questions/:id': 'department-item',
  'DELETE /api/questions/:id': 'department-item',
  'POST /api/questions/:id/review': 'department-item',
  'GET /api/keys': 'session',
  'POST /api/keys': 'session',
  'DELETE /api/keys/:id': 'owner',
  'GET /api/admin/users': 'admin',
  'POST /api/admin/users': 'admin',
  'PATCH /api/admin/users/:id': 'admin',
  'DELETE /api/admin/users/:id': 'admin',
  'POST /api/admin/users/:id/restore': 'admin',
  'POST /api/admin/users/:id/approve': 'admin',
  'POST /api/admin/users/:id/reject': 'admin',
  'PUT /api/admin/users/:id/departments': 'admin',
  'GET /api/admin/departments': 'admin',
  'POST /api/admin/departments': 'admin',
  'PATCH /api/admin/departments/:id': 'admin',
  'DELETE /api/admin/departments/:id': 'admin',
  'GET /api/admin/departments/:id/impact': 'admin',
  'POST /api/admin/departments/:id/restore': 'admin',
  'GET /api/admin/deleted-questions': 'admin',
  'GET /api/admin/tag-categories': 'admin',
  'POST /api/admin/tag-categories/:slug/tags': 'admin',
  'PATCH /api/admin/tags/:id': 'admin',
  'POST /api/admin/tags/:id/archive': 'admin',
  'POST /api/admin/tags/:id/restore': 'admin',
  'GET /api/admin/audit': 'admin',
  'GET /api/admin/audit/export': 'admin',
  'POST /api/admin/questions/:id/restore': 'admin',
  'GET /api/admin/departments/:id/technologies': 'admin',
  'POST /api/admin/departments/:id/technologies': 'admin',
  'DELETE /api/admin/departments/:id/technologies/:id': 'admin',
  'POST /api/admin/departments/:id/technologies/:id/restore': 'admin',
  'PATCH /api/admin/technologies/:id': 'admin',
  'GET /api/admin/technologies/other': 'admin',
  'POST /api/admin/technologies/:id/archive': 'admin',
  'POST /api/admin/technologies/:id/restore': 'admin',
};
