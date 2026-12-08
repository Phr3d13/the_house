/**
 * Action API - REST API endpoints for action scheduling
 */

import { Router } from 'express';
import { scheduleRegistry } from '../action/registry.js';
import { actionScheduler } from '../action/scheduler.js';

const router = Router();

/**
 * GET /api/v1/schedules
 * List all schedules
 */
router.get('/schedules', async (req, res) => {
  try {
    const schedules = scheduleRegistry.getAllSchedules();
    res.json({ schedules });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/v1/schedules/:scheduleId
 * Get a specific schedule
 */
router.get('/schedules/:scheduleId', async (req, res) => {
  try {
    const schedule = scheduleRegistry.getSchedule(req.params.scheduleId);
    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    res.json({ schedule });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/v1/residents/:residentId/schedules
 * Get schedules for a resident
 */
router.get('/residents/:residentId/schedules', async (req, res) => {
  try {
    const schedules = scheduleRegistry.getSchedulesForResident(req.params.residentId);
    res.json({ schedules });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/v1/schedules
 * Create a new schedule
 */
router.post('/schedules', async (req, res) => {
  try {
    const scheduleData = req.body;
    
    // Validate required fields
    if (!scheduleData.residentId || !scheduleData.name) {
      return res.status(400).json({ error: 'Resident ID and schedule name are required' });
    }

    if (!scheduleData.triggerType || !scheduleData.trigger) {
      return res.status(400).json({ error: 'Trigger type and trigger are required' });
    }

    if (!scheduleData.action || !scheduleData.action.type || !scheduleData.action.payload) {
      return res.status(400).json({ error: 'Action type and payload are required' });
    }

    const schedule = await scheduleRegistry.createSchedule(scheduleData);
    res.status(201).json({ schedule });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * PUT /api/v1/schedules/:scheduleId
 * Update a schedule
 */
router.put('/schedules/:scheduleId', async (req, res) => {
  try {
    const schedule = await scheduleRegistry.updateSchedule(req.params.scheduleId, req.body);
    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    res.json({ schedule });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * DELETE /api/v1/schedules/:scheduleId
 * Delete a schedule
 */
router.delete('/schedules/:scheduleId', async (req, res) => {
  try {
    const deleted = await scheduleRegistry.deleteSchedule(req.params.scheduleId);
    if (!deleted) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * PATCH /api/v1/schedules/:scheduleId/enable
 * Enable a schedule
 */
router.patch('/schedules/:scheduleId/enable', async (req, res) => {
  try {
    const schedule = await scheduleRegistry.updateSchedule(req.params.scheduleId, { enabled: true });
    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    res.json({ schedule });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * PATCH /api/v1/schedules/:scheduleId/disable
 * Disable a schedule
 */
router.patch('/schedules/:scheduleId/disable', async (req, res) => {
  try {
    const schedule = await scheduleRegistry.updateSchedule(req.params.scheduleId, { enabled: false });
    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    res.json({ schedule });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/v1/schedules/:scheduleId/trigger
 * Manually trigger a schedule
 */
router.post('/schedules/:scheduleId/trigger', async (req, res) => {
  try {
    const schedule = scheduleRegistry.getSchedule(req.params.scheduleId);
    if (!schedule) {
      return res.status(404).json({ error: 'Schedule not found' });
    }

    const result = await actionScheduler.triggerSchedule(schedule);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/v1/schedules/stats
 * Get schedule statistics
 */
router.get('/schedules/stats', async (req, res) => {
  try {
    const stats = actionScheduler.getStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
