import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import {
    formatZodError,
    platformAdminEndpoint,
    WorkspaceError,
    type VerifiedFn,
} from './workspace-governance-helpers.js';

export type ShowcaseClientsDb = {
    query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
};

export type ShowcaseClientsLogger = {
    error: (error: unknown, msg: string) => void;
};

export type ShowcaseClientDTO = {
    id: string;
    name: string;
    industry: string;
    tagline: string;
    iconName: string;
    logoDataUrl: string | null;
    accentColor: string;
    websiteUrl: string | null;
    sortOrder: number;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ICON_RE = /^[a-z0-9_]{2,64}$/;
const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

const optionalLogoDataUrlSchema = z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string()
        .max(95000, 'Client logo payload is too large; upload a PNG, JPEG, or WebP under 70 KB.')
        .regex(SAFE_DATA_IMAGE_RE, 'Client logo must be a PNG, JPEG, or WebP image uploaded through the portal.')
        .nullable()
        .optional(),
);

const optionalWebsiteUrlSchema = z.preprocess(
    value => (typeof value === 'string' && value.trim() === '' ? null : typeof value === 'string' ? value.trim() : value),
    z.string()
        .max(512, 'Website URL must be 512 characters or fewer.')
        .refine(val => {
            if (!URL.canParse(val)) return false;
            const parsed = new URL(val);
            return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
        }, 'Website URL must use https:// with no embedded credentials.')
        .nullable()
        .optional(),
);

const createClientSchema = z.object({
    name: z.string().trim().min(2, 'Client name must be at least 2 characters.').max(100, 'Client name must be 100 characters or fewer.'),
    industry: z.string().trim().min(2, 'Industry / genre must be at least 2 characters.').max(80, 'Industry / genre must be 80 characters or fewer.'),
    tagline: z.string().trim().max(240, 'Tagline must be 240 characters or fewer.').optional().default(''),
    iconName: z.string().trim().regex(SAFE_ICON_RE, 'Choose a valid Material icon name.').optional().default('corporate_fare'),
    logoDataUrl: optionalLogoDataUrlSchema,
    accentColor: z.string().trim().regex(SAFE_HEX_COLOR_RE, 'Accent color must be a #RRGGBB hex value.').optional().default('#006d77'),
    websiteUrl: optionalWebsiteUrlSchema,
    sortOrder: z.coerce.number().int().min(-1000).max(10000).optional().default(0),
    isActive: z.boolean().optional().default(true),
});

const updateClientSchema = createClientSchema.partial().refine(
    payload => Object.values(payload).some(val => val !== undefined),
    'Provide at least one field to update.',
);

function mapShowcaseClientRow(row: Record<string, unknown>): ShowcaseClientDTO {
    return {
        id: String(row.id),
        name: String(row.name ?? ''),
        industry: String(row.industry ?? ''),
        tagline: String(row.tagline ?? ''),
        iconName: String(row.icon_name ?? 'corporate_fare'),
        logoDataUrl: typeof row.logo_data_url === 'string' && row.logo_data_url ? row.logo_data_url : null,
        accentColor: typeof row.accent_color === 'string' && SAFE_HEX_COLOR_RE.test(row.accent_color) ? row.accent_color : '#006d77',
        websiteUrl: typeof row.website_url === 'string' && row.website_url ? row.website_url : null,
        sortOrder: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : 0,
        isActive: Boolean(row.is_active ?? true),
        createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date(0).toISOString(),
        updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date(0).toISOString(),
    };
}

function isUndefinedTableError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === '42P01');
}

const CLIENT_COLUMNS = `
    id, name, industry, tagline, icon_name, logo_data_url,
    accent_color, website_url, sort_order, is_active, created_at, updated_at
`;

export function publicShowcaseClientsRouter(db: ShowcaseClientsDb, logger?: ShowcaseClientsLogger): Router {
    const router = Router();

    router.get('/', async (_req: Request, res: Response) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const result = await db.query(
                `SELECT ${CLIENT_COLUMNS}
                 FROM public.showcase_clients
                 WHERE is_active = true
                 ORDER BY sort_order ASC, created_at ASC`,
            );
            res.json({
                clients: result.rows.map(mapShowcaseClientRow),
                source: 'database',
            });
        } catch (error) {
            if (isUndefinedTableError(error)) {
                res.json({ clients: [], source: 'uninitialized' });
                return;
            }
            logger?.error(error, 'Failed to load public showcase clients');
            res.status(503).json({ error: 'Showcase clients are temporarily unavailable.' });
        }
    });

    return router;
}

export function adminShowcaseClientsRouter(
    verify: VerifiedFn,
    db: ShowcaseClientsDb,
    logger: ShowcaseClientsLogger,
): Router {
    const router = Router();

    router.get('/', platformAdminEndpoint(verify, logger, async (_req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const result = await db.query(
                `SELECT ${CLIENT_COLUMNS}
                 FROM public.showcase_clients
                 ORDER BY sort_order ASC, created_at ASC`,
            );
            res.json({ clients: result.rows.map(mapShowcaseClientRow) });
        } catch (error) {
            if (isUndefinedTableError(error)) {
                throw new WorkspaceError(503, 'Showcase clients migration (056_showcase_clients.sql) has not been applied yet.');
            }
            throw error;
        }
    }));

    router.post('/', platformAdminEndpoint(verify, logger, async (req, res, actor) => {
        const parsed = createClientSchema.safeParse(req.body);
        if (!parsed.success) {
            throw new WorkspaceError(400, formatZodError(parsed.error, 'Check the client details and try again.'));
        }
        const data = parsed.data;
        const createdBy = UUID_RE.test(actor.sub) ? actor.sub : null;

        try {
            const result = await db.query(
                `INSERT INTO public.showcase_clients (
                    name, industry, tagline, icon_name, logo_data_url,
                    accent_color, website_url, sort_order, is_active, created_by
                 )
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                 RETURNING ${CLIENT_COLUMNS}`,
                [
                    data.name,
                    data.industry,
                    data.tagline,
                    data.iconName,
                    data.logoDataUrl ?? null,
                    data.accentColor,
                    data.websiteUrl ?? null,
                    data.sortOrder,
                    data.isActive,
                    createdBy,
                ],
            );
            res.status(201).json({ client: mapShowcaseClientRow(result.rows[0]) });
        } catch (error) {
            if (isUndefinedTableError(error)) {
                throw new WorkspaceError(503, 'Showcase clients migration (056_showcase_clients.sql) has not been applied yet.');
            }
            throw error;
        }
    }));

    router.patch('/:id', platformAdminEndpoint(verify, logger, async (req, res) => {
        const clientId = String(req.params.id || '').trim();
        if (!UUID_RE.test(clientId)) {
            throw new WorkspaceError(400, 'Invalid showcase client ID.');
        }
        const parsed = updateClientSchema.safeParse(req.body);
        if (!parsed.success) {
            throw new WorkspaceError(400, formatZodError(parsed.error, 'Check the updated client fields and try again.'));
        }

        const updates: string[] = [];
        const values: unknown[] = [];
        const columnMap: Array<[keyof z.infer<typeof updateClientSchema>, string]> = [
            ['name', 'name'],
            ['industry', 'industry'],
            ['tagline', 'tagline'],
            ['iconName', 'icon_name'],
            ['logoDataUrl', 'logo_data_url'],
            ['accentColor', 'accent_color'],
            ['websiteUrl', 'website_url'],
            ['sortOrder', 'sort_order'],
            ['isActive', 'is_active'],
        ];

        for (const [key, column] of columnMap) {
            const value = parsed.data[key];
            if (value !== undefined) {
                values.push(value);
                updates.push(`${column} = $${values.length}`);
            }
        }

        updates.push('updated_at = NOW()');
        values.push(clientId);

        try {
            const result = await db.query(
                `UPDATE public.showcase_clients
                 SET ${updates.join(', ')}
                 WHERE id = $${values.length}
                 RETURNING ${CLIENT_COLUMNS}`,
                values,
            );
            if (!result.rows.length) {
                throw new WorkspaceError(404, 'Showcase client not found.');
            }
            res.json({ client: mapShowcaseClientRow(result.rows[0]) });
        } catch (error) {
            if (error instanceof WorkspaceError) throw error;
            if (isUndefinedTableError(error)) {
                throw new WorkspaceError(503, 'Showcase clients migration (056_showcase_clients.sql) has not been applied yet.');
            }
            throw error;
        }
    }));

    router.delete('/:id', platformAdminEndpoint(verify, logger, async (req, res) => {
        const clientId = String(req.params.id || '').trim();
        if (!UUID_RE.test(clientId)) {
            throw new WorkspaceError(400, 'Invalid showcase client ID.');
        }
        try {
            const result = await db.query(
                `DELETE FROM public.showcase_clients WHERE id = $1 RETURNING id`,
                [clientId],
            );
            if (!result.rows.length) {
                throw new WorkspaceError(404, 'Showcase client not found.');
            }
            res.json({ removed: true, id: clientId });
        } catch (error) {
            if (error instanceof WorkspaceError) throw error;
            if (isUndefinedTableError(error)) {
                throw new WorkspaceError(503, 'Showcase clients migration (056_showcase_clients.sql) has not been applied yet.');
            }
            throw error;
        }
    }));

    return router;
}
