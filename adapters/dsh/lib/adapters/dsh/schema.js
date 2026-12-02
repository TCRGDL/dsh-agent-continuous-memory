import z from '@deepseek-ai/schemastery';
export const Config = z.object({
    presetBindingsPath: z.string(),
    sessionsPath: z.string(),
    host: z.string().default('dsh'),
    autoBind: z.boolean().default(false),
    backup: z.object({
        enabled: z.boolean().default(false),
        outDir: z.string().default(''),
        keep: z.number().step(1).min(0).default(0),
        maxIntervalHours: z.number().step(1).min(0).default(24),
        dailyAt: z.string().default('03:00'),
        request: z.string().default(''),
        last_result: z.string().default(''),
        last_completed_at: z.string().default(''),
        last_error: z.string().default(''),
    }).volatile().default({}),
});
