export function requireUser(req, res, next) {
  if (!req.session?.user) return res.sendStatus(401);
  next();
}
export function requireAdmin(req, res, next) {
  if (!req.session?.user?.isAdmin) return res.sendStatus(403);
  next();
}
