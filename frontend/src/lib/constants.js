// Labels and options shared by the portals.

export const PORTALS = {
  user:     { name: 'Self-service portal', home: 'new',
              nav: [['new', 'Raise a ticket'], ['support', 'Get support'], ['mine', 'My tickets'], ['kb', 'Knowledge']] },
  security: { name: 'Security portal', home: 'queue',
              nav: [['queue', 'Approval queue'], ['all', 'All tickets'], ['kb', 'Knowledge']] },
  network:  { name: 'Network portal', home: 'queue',
              nav: [['queue', 'Implementation queue'], ['all', 'All tickets'], ['kb', 'Knowledge']] },
  admin:    { name: 'Admin portal', home: 'users',
              nav: [['users', 'Users', 'admin.users'], ['roles', 'Roles', 'admin.roles'],
                    ['idp', 'Sign-in providers', 'admin.identity'], ['templates', 'Request templates', 'admin.templates'],
                    ['support', 'Support products', 'admin.templates'],
                    ['all', 'All tickets', 'ticket.view_all'], ['audit', 'Audit log', 'admin.audit']] },
};

export const TYPES = {
  incident: { label: 'Incident', icon: '!', blurb: 'Something is broken or not working as it should.' },
  request:  { label: 'Request',  icon: '+', blurb: 'You need access, a firewall rule, a port or something new.' },
  change:   { label: 'Change',   icon: '⇄', blurb: 'A planned change to network or systems.' },
  support:  { label: 'Support',  icon: '?', blurb: 'Help with an application such as ChatGPT. The AI assistant answers from its documentation first.' },
};

export const SUPPORT_CATEGORIES = [['how-to', 'How do I…'], ['access-licence', 'Access or licence'], ['bug', 'Something is not working'],
  ['feature-request', 'Feature request'], ['account', 'Account'], ['other', 'Other']];

export const STATUS = {
  new: 'New', pending_approval: 'Awaiting security approval', pending_implementation: 'Awaiting implementation',
  in_progress: 'In progress', resolved: 'Resolved', rejected: 'Rejected', cancelled: 'Cancelled',
};
export const OPEN_STATUSES = 'new,pending_approval,pending_implementation,in_progress';
export const CLOSED_STATUSES = 'resolved,rejected,cancelled';

export const OPTIONS = {
  category: [['network', 'Network'], ['access', 'Access / accounts'], ['security', 'Security'],
             ['hardware', 'Hardware'], ['software', 'Software'], ['other', 'Other']],
  impact: [[3, 'Just me'], [2, 'A team or department'], [1, 'The whole organisation']],
  urgency_num: [[3, 'It can wait'], [2, 'Work is degraded'], [1, 'Work has stopped']],
  item: [['firewall_rule', 'Firewall rule'], ['vpn_access', 'VPN access'], ['network_port', 'Network port / cabling'],
         ['wifi_access', 'Wi-Fi access'], ['dns_record', 'DNS record'], ['new_vlan', 'New VLAN / subnet'], ['other', 'Other']],
  urgency: [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']],
  change_type: [['standard', 'Standard (pre-approved, low risk)'], ['normal', 'Normal'], ['emergency', 'Emergency (restores service)']],
  risk: [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']],
  kb_category: [['network', 'Network'], ['access', 'Access'], ['security', 'Security'], ['hardware', 'Hardware'],
                ['software', 'Software'], ['how-to', 'How-to']],
};

export const FIELD_LABELS = {
  category: 'Category', affected_service: 'Affected service', impact: 'Impact', urgency: 'Urgency',
  item: 'Item', justification: 'Business justification', needed_by: 'Needed by',
  change_type: 'Change type', risk: 'Risk', affected_ci: 'Affected system', implementation_plan: 'Implementation plan',
  rollback_plan: 'Rollback plan', planned_start: 'Planned start', planned_end: 'Planned end', form: 'Form',
  product_name: 'Product',
};

export const TEAM_LABEL = { user: 'Employee portal', security: 'Security portal', network: 'Network portal', admin: 'Admin portal' };

export const IDP_KINDS = {
  entra: { label: 'Microsoft Entra ID', claim: 'groups' },
  google: { label: 'Google Workspace', claim: 'hd' },
  okta: { label: 'Okta', claim: 'groups' },
  oidc: { label: 'Other OpenID Connect provider', claim: 'groups' },
};

export const INDEX_LABEL = { never: 'Not indexed yet', running: 'Indexing…', ready: 'Ready', failed: 'Indexing failed' };

export const optionLabel = (key, value) => (OPTIONS[key] || []).find(([v]) => String(v) === String(value))?.[1] ?? value;
