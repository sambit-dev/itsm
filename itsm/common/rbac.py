"""Role-based access control: the permission catalogue and the built-in roles.

A role has a team and a set of permissions. The team decides which portal its members
use and which workflow queue they work (user / security / network / admin). The
permissions decide what they may do. Admins can add custom roles in the admin portal.
"""

TEAMS = {
    "user": "Employees: raise and track their own tickets",
    "security": "Security team: approval queue",
    "network": "Network team: implementation queue",
    "admin": "Administrators: users, roles, sign-in and templates",
}

PERMISSIONS = {
    "ticket.create": "Raise incidents, requests and changes",
    "ticket.view_all": "See every ticket, not only their own",
    "workflow.approve": "Approve or reject tickets in their team's approval queue",
    "workflow.implement": "Start and complete work in their team's implementation queue",
    "knowledge.write": "Write and edit knowledge articles, see drafts",
    "admin.users": "Create users, change roles, disable accounts, reset passwords",
    "admin.roles": "Create and edit roles and their permissions",
    "admin.identity": "Configure sign-in providers (Microsoft Entra ID, Google, Okta, OIDC)",
    "admin.templates": "Manage request templates and support products (documentation, indexing), use the AI assistant",
    "admin.audit": "Read the admin audit log",
}

BUILTIN_ROLES = [
    {"key": "user", "name": "Employee", "team": "user",
     "description": "Raises and tracks their own tickets.",
     "permissions": ["ticket.create"]},
    {"key": "security", "name": "Security analyst", "team": "security",
     "description": "Reviews and approves every ticket before implementation.",
     "permissions": ["ticket.create", "ticket.view_all", "workflow.approve", "knowledge.write"]},
    {"key": "network", "name": "Network engineer", "team": "network",
     "description": "Implements approved tickets.",
     "permissions": ["ticket.create", "ticket.view_all", "workflow.implement", "knowledge.write"]},
    {"key": "admin", "name": "Administrator", "team": "admin",
     "description": "Manages users, roles, sign-in providers and request templates.",
     "permissions": ["ticket.view_all", "knowledge.write", "admin.users", "admin.roles",
                     "admin.identity", "admin.templates", "admin.audit"]},
]

# The last enabled holder of these must not lose them (prevents locking everyone out).
ADMIN_CORE = ("admin.users", "admin.roles")
