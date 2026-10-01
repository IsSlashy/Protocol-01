// Fixture: the '@/' alias resolves to apps/web/ (apps/web/vitest.pool.config.mts).
// The target is a tracked apps/web file with no imports of its own.
import { translateInterval } from '@/lib/pay/intervalLabel';
export const aliased = translateInterval;
