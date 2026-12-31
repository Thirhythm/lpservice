const nullableString = { type: ["string", "null"] };

export const idParamsSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
  },
  required: ["id"],
};

export const okSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
  },
  required: ["ok"],
};

export const accountUserSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    username: { type: "string" },
    email: { type: "string" },
    role: { type: "string" },
    status: { type: "string" },
    bannedUntil: nullableString,
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
  },
  required: [
    "id",
    "username",
    "email",
    "role",
    "status",
    "bannedUntil",
    "createdAt",
    "updatedAt",
  ],
};

export const userResponseSchema = {
  type: "object",
  properties: {
    user: accountUserSchema,
  },
  required: ["user"],
};

export const usersListSchema = {
  type: "object",
  properties: {
    users: { type: "array", items: accountUserSchema },
    total: { type: "integer" },
    page: { type: "integer" },
    perPage: { type: "integer" },
  },
  required: ["users", "total", "page", "perPage"],
};

export const sessionSchema = {
  type: "object",
  properties: {
    token: { type: "string" },
    expiresAt: { type: "string" },
    user: accountUserSchema,
  },
  required: ["token", "expiresAt", "user"],
};

export const codeRequestResultSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    retryAfterSeconds: { type: "integer" },
    expiresInSeconds: { type: "integer" },
  },
  required: ["ok", "retryAfterSeconds", "expiresInSeconds"],
};

export const serviceStateSchema = {
  type: "object",
  properties: {
    mode: { type: "string" },
    updatedAt: nullableString,
  },
  required: ["mode", "updatedAt"],
};

export const usersQuerySchema = {
  type: "object",
  properties: {
    q: { type: "string" },
    search: { type: "string" },
    role: { type: "string", enum: ["superadmin", "admin", "reviewer", "user"] },
    page: { type: "integer", minimum: 1 },
    perPage: { type: "integer", minimum: 1, maximum: 200 },
  },
};

export const banBodySchema = {
  type: "object",
  properties: {
    durationDays: { type: ["integer", "null"], minimum: 1, maximum: 36500 },
  },
  required: ["durationDays"],
};

export const profileBodySchema = {
  type: "object",
  properties: {
    username: { type: "string" },
    email: { type: "string" },
    password: { type: "string" },
  },
};

export const roleBodySchema = {
  type: "object",
  properties: {
    role: { type: "string", enum: ["user", "reviewer", "admin", "superadmin"] },
  },
  required: ["role"],
};

export const serviceModeBodySchema = {
  type: "object",
  properties: {
    mode: { type: "string", enum: ["running", "maintenance"] },
  },
  required: ["mode"],
};

export const auditLogSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    actorId: nullableString,
    actorUsername: { type: "string" },
    actorRole: nullableString,
    action: { type: "string" },
    targetType: nullableString,
    targetId: nullableString,
    outcome: { type: "string" },
    detail: nullableString,
    ip: nullableString,
    createdAt: { type: "string" },
  },
  required: [
    "id",
    "actorId",
    "actorUsername",
    "actorRole",
    "action",
    "targetType",
    "targetId",
    "outcome",
    "detail",
    "ip",
    "createdAt",
  ],
};

export const auditLogsQuerySchema = {
  type: "object",
  properties: {
    page: { type: "integer", minimum: 1 },
    perPage: { type: "integer", minimum: 1, maximum: 200 },
    action: { type: "string" },
    actor: { type: "string" },
    outcome: { type: "string", enum: ["success", "failure"] },
  },
};

export const auditLogsResponseSchema = {
  type: "object",
  properties: {
    logs: { type: "array", items: auditLogSchema },
    total: { type: "integer" },
    page: { type: "integer" },
    perPage: { type: "integer" },
  },
  required: ["logs", "total", "page", "perPage"],
};

export const emailBodySchema = {
  type: "object",
  properties: {
    email: { type: "string" },
  },
  required: ["email"],
};

export const registerBodySchema = {
  type: "object",
  properties: {
    username: { type: "string" },
    email: { type: "string" },
    password: { type: "string" },
    code: { type: "string" },
  },
  required: ["username", "email", "password", "code"],
};

export const passwordResetBodySchema = {
  type: "object",
  properties: {
    email: { type: "string" },
    code: { type: "string" },
    newPassword: { type: "string" },
  },
  required: ["email", "code", "newPassword"],
};

export const loginBodySchema = {
  type: "object",
  properties: {
    email: { type: "string" },
    password: { type: "string" },
  },
  required: ["email", "password"],
};

export const updateProfileBodySchema = {
  type: "object",
  properties: {
    username: { type: "string" },
    email: { type: "string" },
    code: { type: "string" },
  },
};

export const changePasswordBodySchema = {
  type: "object",
  properties: {
    currentPassword: { type: "string" },
    newPassword: { type: "string" },
  },
  required: ["currentPassword", "newPassword"],
};

export const configDocumentSchema = {
  type: "object",
  properties: {
    version: { type: "integer" },
    config: {},
    updatedAt: nullableString,
  },
  required: ["version", "config", "updatedAt"],
};

export const configBodySchema = {
  type: "object",
  properties: {
    version: { type: "integer" },
    config: {},
  },
  required: ["version", "config"],
};

const mailBaseProperties = {
  id: { type: "string" },
  title: { type: "string" },
  content: { type: "string" },
  sender: { type: "string" },
  pinned: { type: "boolean" },
  createdAt: { type: "string" },
  updatedAt: { type: "string" },
  expiresAt: { type: "string" },
};

const mailBaseRequired = [
  "id",
  "title",
  "content",
  "sender",
  "pinned",
  "createdAt",
  "updatedAt",
  "expiresAt",
];

export const clientMailSchema = {
  type: "object",
  properties: {
    ...mailBaseProperties,
    read: { type: "boolean" },
    readAt: nullableString,
  },
  required: [...mailBaseRequired, "read", "readAt"],
};

export const adminMailSchema = {
  type: "object",
  properties: {
    ...mailBaseProperties,
    audience: { type: "string" },
    recipients: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          username: { type: "string" },
          email: { type: "string" },
        },
        required: ["id", "username", "email"],
      },
    },
    createdBy: nullableString,
  },
  required: [...mailBaseRequired, "audience", "recipients", "createdBy"],
};

export const adminMailResponseSchema = {
  type: "object",
  properties: {
    mail: adminMailSchema,
  },
  required: ["mail"],
};

export const adminMailListResponseSchema = {
  type: "object",
  properties: {
    mails: { type: "array", items: adminMailSchema },
  },
  required: ["mails"],
};

export const mailListQuerySchema = {
  type: "object",
  properties: {
    page: { type: "integer", minimum: 1 },
    perPage: { type: "integer", minimum: 1, maximum: 200 },
  },
};

export const userMailsResponseSchema = {
  type: "object",
  properties: {
    mails: { type: "array", items: clientMailSchema },
    total: { type: "integer" },
    page: { type: "integer" },
    perPage: { type: "integer" },
  },
  required: ["mails", "total"],
};

export const mailReadResponseSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    readAt: { type: "string" },
  },
  required: ["ok", "readAt"],
};

const mailFieldProperties = {
  title: { type: "string" },
  sender: { type: "string" },
  content: { type: "string" },
  pinned: { type: "boolean" },
};

export const mailCreateBodySchema = {
  type: "object",
  properties: {
    ...mailFieldProperties,
    ttlDays: { type: "integer" },
    audience: { type: "string" },
    recipients: { type: "array", items: { type: "string" } },
  },
  required: ["title", "sender", "content"],
};

export const mailUpdateBodySchema = {
  type: "object",
  properties: mailFieldProperties,
};

export const chartRecordSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    path: { type: "string" },
    title: { type: "string" },
    creator: { type: "string" },
    size: { type: "number" },
    modified: { type: "string" },
    status: { type: "string" },
    url: { type: "string" },
  },
  required: ["name", "path", "title", "creator", "size", "modified", "status", "url"],
};

export const chartListResponseSchema = {
  type: "object",
  properties: {
    charts: { type: "array", items: chartRecordSchema },
    skipped: { type: "integer" },
  },
  required: ["charts", "skipped"],
};

export const chartUploadQuerySchema = {
  type: "object",
  properties: {
    name: { type: "string" },
  },
};

export const chartUploadResponseSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    name: { type: "string" },
    path: { type: "string" },
    title: { type: "string" },
    renamed: { type: "boolean" },
  },
  required: ["ok", "name", "path", "title", "renamed"],
};

export const chartRemoveBodySchema = {
  type: "object",
  properties: {
    path: { type: "string" },
  },
  required: ["path"],
};

export const chartRemoveResponseSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    path: { type: "string" },
  },
  required: ["ok", "path"],
};

export const healthResponseSchema = {
  type: "object",
  properties: {
    status: { type: "string" },
  },
  required: ["status"],
};

export const moduleQuerySchema = {
  type: "object",
  properties: {
    module: { type: "string" },
  },
  required: ["module"],
};

export const downloadFileSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    path: { type: "string" },
    size: { type: "number" },
    modified: { type: "string" },
    url: { type: "string" },
  },
  required: ["name", "path", "size", "modified", "url"],
};

export const downloadResponseSchema = {
  type: "object",
  properties: {
    module: { type: "string" },
    files: { type: "array", items: downloadFileSchema },
  },
  required: ["module", "files"],
};

export const sha256FileSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    path: { type: "string" },
    size: { type: "number" },
    modified: { type: "string" },
    sha256: { type: "string" },
    error: { type: "string" },
  },
  required: ["name", "path", "size", "modified", "sha256"],
};

export const sha256ResponseSchema = {
  type: "object",
  properties: {
    module: { type: "string" },
    files: { type: "array", items: sha256FileSchema },
  },
  required: ["module", "files"],
};

export const sha256JobSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    module: { type: "string" },
    status: { type: "string" },
    total: { type: "integer" },
    processed: { type: "integer" },
    succeeded: { type: "integer" },
    failed: { type: "integer" },
    error: nullableString,
    createdAt: { type: "string" },
    startedAt: nullableString,
    finishedAt: nullableString,
  },
  required: [
    "id",
    "module",
    "status",
    "total",
    "processed",
    "succeeded",
    "failed",
    "error",
    "createdAt",
    "startedAt",
    "finishedAt",
  ],
};

export const sha256JobResponseSchema = {
  type: "object",
  properties: {
    job: sha256JobSchema,
  },
  required: ["job"],
};

export const systemMetricsSchema = {
  type: "object",
  properties: {
    sampledAt: { type: "string" },
    hostname: { type: "string" },
    platform: { type: "string" },
    arch: { type: "string" },
    uptimeSeconds: { type: "integer" },
    cpu: {
      type: "object",
      properties: {
        usagePercent: { type: "number" },
        cores: { type: "integer" },
      },
      required: ["usagePercent", "cores"],
    },
    memory: {
      type: "object",
      properties: {
        totalBytes: { type: "number" },
        usedBytes: { type: "number" },
        freeBytes: { type: "number" },
        usagePercent: { type: "number" },
      },
      required: ["totalBytes", "usedBytes", "freeBytes", "usagePercent"],
    },
    disk: {
      type: ["object", "null"],
      properties: {
        path: { type: "string" },
        totalBytes: { type: "number" },
        usedBytes: { type: "number" },
        availableBytes: { type: "number" },
        usagePercent: { type: "number" },
      },
      required: ["path", "totalBytes", "usedBytes", "availableBytes", "usagePercent"],
    },
    load: {
      type: "object",
      properties: {
        one: { type: "number" },
        five: { type: "number" },
        fifteen: { type: "number" },
      },
      required: ["one", "five", "fifteen"],
    },
  },
  required: [
    "sampledAt",
    "hostname",
    "platform",
    "arch",
    "uptimeSeconds",
    "cpu",
    "memory",
    "disk",
    "load",
  ],
};

const queryBooleanSchema = {
  anyOf: [{ type: "boolean" }, { type: "string", enum: ["0", "1"] }],
};

export const cloudEntrySchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    path: { type: "string" },
    isDir: { type: "boolean" },
    size: { type: "number" },
    modified: { type: "string" },
    created: { type: "string" },
    type: { type: "integer" },
    hashInfo: {
      type: ["object", "null"],
      additionalProperties: { type: "string" },
    },
    url: nullableString,
  },
  required: [
    "name",
    "path",
    "isDir",
    "size",
    "modified",
    "created",
    "type",
    "hashInfo",
    "url",
  ],
};

export const cloudListResponseSchema = {
  type: "object",
  properties: {
    path: { type: "string" },
    files: { type: "array", items: cloudEntrySchema },
    nextCursor: nullableString,
    write: { type: "boolean" },
    provider: nullableString,
  },
  required: ["path", "files", "nextCursor", "write", "provider"],
};

export const cloudListQuerySchema = {
  type: "object",
  properties: {
    path: { type: "string" },
    cursor: { type: "string" },
    perPage: { type: "integer", minimum: 1, maximum: 1000 },
    refresh: queryBooleanSchema,
  },
};

export const cloudInfoResponseSchema = {
  type: "object",
  properties: {
    file: cloudEntrySchema,
  },
  required: ["file"],
};

export const cloudPathQuerySchema = {
  type: "object",
  properties: {
    path: { type: "string" },
  },
};

export const cloudDirEntrySchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    path: { type: "string" },
    modified: { type: "string" },
  },
  required: ["name", "path", "modified"],
};

export const cloudDirsResponseSchema = {
  type: "object",
  properties: {
    path: { type: "string" },
    dirs: { type: "array", items: cloudDirEntrySchema },
  },
  required: ["path", "dirs"],
};

export const cloudSearchQuerySchema = {
  type: "object",
  properties: {
    parent: { type: "string" },
    q: { type: "string" },
    scope: { type: "string", enum: ["0", "1", "folder", "recursive"] },
    page: { type: "integer", minimum: 1 },
    perPage: { type: "integer", minimum: 1, maximum: 200 },
  },
};

export const cloudSearchResponseSchema = {
  type: "object",
  properties: {
    files: { type: "array", items: cloudEntrySchema },
    total: { type: "integer" },
  },
  required: ["files", "total"],
};

export const cloudRenameBodySchema = {
  type: "object",
  properties: {
    path: { type: "string" },
    name: { type: "string" },
    overwrite: { type: "boolean" },
  },
  required: ["path", "name"],
};

export const cloudTransferBodySchema = {
  type: "object",
  properties: {
    srcDir: { type: "string" },
    dstDir: { type: "string" },
    names: { type: "array", items: { type: "string" } },
    overwrite: { type: "boolean" },
    skipExisting: { type: "boolean" },
    merge: { type: "boolean" },
  },
  required: ["srcDir", "dstDir", "names"],
};

export const cloudRemoveBodySchema = {
  type: "object",
  properties: {
    dir: { type: "string" },
    names: { type: "array", items: { type: "string" } },
  },
  required: ["names"],
};

export const cloudUploadQuerySchema = {
  type: "object",
  properties: {
    path: { type: "string" },
    overwrite: queryBooleanSchema,
  },
};

export const cloudUploadResponseSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    path: { type: "string" },
    size: { type: "number" },
  },
  required: ["ok", "path", "size"],
};

export const cloudJobsQuerySchema = {
  type: "object",
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 },
  },
};

export const cloudJobPayloadSchema = {
  type: "object",
  properties: {
    path: { type: "string" },
    name: { type: "string" },
    overwrite: { type: "boolean" },
    skipExisting: { type: "boolean" },
    merge: { type: "boolean" },
    srcDir: { type: "string" },
    dstDir: { type: "string" },
    dir: { type: "string" },
    names: { type: "array", items: { type: "string" } },
  },
};

export const cloudJobSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    status: { type: "string" },
    processed: { type: "integer" },
    total: { type: "integer" },
    error: nullableString,
    summary: nullableString,
    createdBy: nullableString,
    createdAt: { type: "string" },
    startedAt: nullableString,
    finishedAt: nullableString,
    updatedAt: { type: "string" },
    payload: cloudJobPayloadSchema,
  },
  required: [
    "id",
    "type",
    "status",
    "processed",
    "total",
    "error",
    "summary",
    "createdBy",
    "createdAt",
    "startedAt",
    "finishedAt",
    "updatedAt",
    "payload",
  ],
};

export const cloudJobResponseSchema = {
  type: "object",
  properties: {
    job: cloudJobSchema,
  },
  required: ["job"],
};

export const cloudJobsResponseSchema = {
  type: "object",
  properties: {
    jobs: { type: "array", items: cloudJobSchema },
  },
  required: ["jobs"],
};

export const dashboardOverviewSchema = {
  type: "object",
  properties: {
    totalUsers: { type: "integer" },
    service: serviceStateSchema,
    generatedAt: { type: "string" },
    system: systemMetricsSchema,
  },
  required: ["totalUsers", "service", "generatedAt"],
};
