/**
 * House Core Types
 * Domain types for resident identity and persistence
 */

import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';

// Base schema for all House entities
export const HouseEntitySchema = z.object({
  id: z.string().uuid(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime().optional(),
});

// Resident identity - immutable House-owned ID, mutable presentation
// State is stored as JSON string but accepted as object from API
export const ResidentSchema = z.object({
  id: z.string().uuid().optional().default(createId),
  name: z.string().min(1).max(255),
  system_prompt: z.string().min(1),
  state: z.any().transform((val) => typeof val === 'string' ? val : JSON.stringify(val)).default('{}'),
  created_at: z.string().datetime().optional().default(getCurrentTimestamp),
  updated_at: z.string().datetime().optional(),
});

// Room types
export const RoomTypeSchema = z.enum(['private', 'shared', 'commons', 'library']);

export const RoomSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(255),
  description: z.string().optional(),
  type: RoomTypeSchema,
  owner_kind: z.enum(['house', 'user', 'resident', 'role', 'legacy']).optional(),
  owner_id: z.string().nullable().optional(),
  canonical_purpose: z.enum(['common', 'resident_home']).nullable().optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime().optional(),
});

// Memory types
export const MemoryTypeSchema = z.enum([
  'fact',
  'preference',
  'goal',
  'task',
  'working_note',
  'conversation_entry',
]);

export const MemorySchema = z.object({
  id: z.string().uuid(),
  resident_id: z.string().uuid(),
  type: MemoryTypeSchema,
  content: z.string(),
  metadata: z.string().refine((json) => {
    try {
      JSON.parse(json);
      return true;
    } catch {
      return false;
    }
  }, { message: 'metadata must be valid JSON' }),
  created_at: z.string().datetime(),
});

// Status schema for residents
export const ResidentStatusSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['active', 'deactivated']),
  status_reason: z.string().optional(),
  status_updated_at: z.string().datetime().optional(),
});

// API response schemas
export const ApiResponseSchema = z.object({
  success: z.boolean(),
  data: z.any().optional(),
  error: z.string().optional(),
  code: z.string().optional(),
  timestamp: z.string().datetime(),
});

export const PaginatedResponseSchema = z.object({
  data: z.array(z.any()),
  pagination: z.object({
    page: z.number(),
    per_page: z.number(),
    total: z.number(),
    total_pages: z.number(),
  }),
});

// Helper functions
export function createId() {
  return uuidv7();
}

export function getCurrentTimestamp() {
  return new Date().toISOString();
}

export function createResident(data) {
  return ResidentSchema.parse({
    id: createId(),
    created_at: getCurrentTimestamp(),
    ...data,
    updated_at: getCurrentTimestamp(),
  });
}

export function createRoom(data) {
  return RoomSchema.parse({
    id: createId(),
    created_at: getCurrentTimestamp(),
    ...data,
    updated_at: getCurrentTimestamp(),
  });
}

export function createMemory(data) {
  return MemorySchema.parse({
    id: createId(),
    created_at: getCurrentTimestamp(),
    ...data,
  });
}

// Type inference from schemas
export const Resident = /** @type {z.infer<typeof ResidentSchema>} */ ({}); // Placeholder for type inference
export const Room = /** @type {z.infer<typeof RoomSchema>} */ ({}); // Placeholder for type inference
export const Memory = /** @type {z.infer<typeof MemorySchema>} */ ({}); // Placeholder for type inference
