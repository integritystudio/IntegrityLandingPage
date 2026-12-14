import { z } from 'zod';

// API Key Management
export const CreateApiKeyBodySchema = z.object({
  name: z.string().min(1).max(255).optional(),
  expires_at: z
    .string()
    .datetime()
    .refine((value) => Date.parse(value) > Date.now(), 'expires_at must be in the future')
    .optional(),
}).strict();

export type CreateApiKeyBody = z.infer<typeof CreateApiKeyBodySchema>;

/**
 * `POST /v1/internal/provision` body, sent by the Auth0 post-login Action. The profile fields
 * are computed by the Action (`profileFields`): `last_login` is absent on a refresh-token
 * exchange and is the session's authentication time on a silent sign-in (UA02, CR60);
 * `login_count` is absent when Auth0 supplies no stats.
 */
export const ProvisionUserBodySchema = z.object({
  auth0_id: z.string().min(1),
  email: z.string().nullish(),
  email_verified: z.boolean(),
  connection_strategy: z.string().nullish(),
  name: z.string().nullable(),
  nickname: z.string().nullable(),
  picture: z.string().nullable(),
  login_count: z.number().int().nonnegative().optional(),
  last_login: z.string().datetime().optional(),
}).strict();

export type ProvisionUserBody = z.infer<typeof ProvisionUserBodySchema>;

// Query parameters
export const OrgIdParamSchema = z.object({
  orgId: z.string().uuid('Invalid organization ID format'),
});

export type OrgIdParam = z.infer<typeof OrgIdParamSchema>;

export const ApiKeyIdParamSchema = z.object({
  orgId: z.string().uuid('Invalid organization ID format'),
  keyId: z.string().uuid('Invalid API key ID format'),
});

export type ApiKeyIdParam = z.infer<typeof ApiKeyIdParamSchema>;

// Pagination
export const PaginationParamsSchema = z.object({
  limit: z.coerce.number().int().positive().max(1000).optional().default(50),
  offset: z.coerce.number().int().nonnegative().optional().default(0),
});

export type PaginationParams = z.infer<typeof PaginationParamsSchema>;

// Stripe Event (webhook)
export const StripeEventBodySchema = z.object({
  id: z.string(),
  type: z.string(),
  created: z.number(),
  data: z.object({
    object: z.record(z.string(), z.unknown()),
    previous_attributes: z.record(z.string(), z.unknown()).optional(),
  }),
});

export type StripeEventBody = z.infer<typeof StripeEventBodySchema>;
