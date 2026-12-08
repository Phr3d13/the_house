/**
 * Tool API - REST API endpoints for tool management
 */

import { Router } from 'express';
import { toolRegistry } from '../tool/registry.js';
import { toolExecutor } from '../tool/executor.js';

const router = Router();

/**
 * GET /api/v1/tools
 * List all tools
 */
router.get('/tools', async (req, res) => {
  try {
    const tools = toolRegistry.getAllTools();
    res.json({ tools });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/v1/tools/:toolId
 * Get a specific tool
 */
router.get('/tools/:toolId', async (req, res) => {
  try {
    const tool = toolRegistry.getTool(req.params.toolId);
    if (!tool) {
      return res.status(404).json({ error: 'Tool not found' });
    }
    res.json({ tool });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/v1/tools
 * Create a new tool
 */
router.post('/tools', async (req, res) => {
  try {
    const toolData = req.body;
    
    // Validate required fields
    if (!toolData.name || !toolData.description) {
      return res.status(400).json({ error: 'Tool name and description are required' });
    }

    const tool = await toolRegistry.createTool(toolData);
    res.status(201).json({ tool });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * PUT /api/v1/tools/:toolId
 * Update a tool
 */
router.put('/tools/:toolId', async (req, res) => {
  try {
    const tool = await toolRegistry.updateTool(req.params.toolId, req.body);
    if (!tool) {
      return res.status(404).json({ error: 'Tool not found' });
    }
    res.json({ tool });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * DELETE /api/v1/tools/:toolId
 * Delete a tool
 */
router.delete('/tools/:toolId', async (req, res) => {
  try {
    const deleted = await toolRegistry.deleteTool(req.params.toolId);
    if (!deleted) {
      return res.status(404).json({ error: 'Tool not found' });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/v1/tools/:toolId/execute
 * Execute a tool
 */
router.post('/tools/:toolId/execute', async (req, res) => {
  try {
    const { residentId } = req.body;
    const result = await toolExecutor.executeTool(req.params.toolId, req.body.args, residentId);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/v1/tools/available
 * Get available tools for a resident
 */
router.get('/tools/available', async (req, res) => {
  try {
    const { residentId } = req.query;
    const tools = toolExecutor.getAvailableTools(residentId);
    res.json({ tools });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/v1/tools/stats
 * Get tool execution statistics
 */
router.get('/tools/stats', async (req, res) => {
  try {
    const stats = toolExecutor.getStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/v1/tools/builtin
 * Get builtin tools
 */
router.get('/tools/builtin', async (req, res) => {
  try {
    const tools = toolRegistry.getBuiltinTools();
    res.json({ tools });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
