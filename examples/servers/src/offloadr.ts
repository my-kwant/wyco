import { createServer } from '@wyco/sdk'
import OpenAI from 'openai'
import z from 'zod'

const offloadr = createServer('offloadr', {
  description:
    'Offloadr is a tool that helps you offload coding tasks to models running locally over OpenAI-compatible APIs.',
})

const Project = z.object({
    name: z.string().describe('The name of the project'),
    description: z.string().describe('The description of the project'),
    scopes: z.array(z.string()).describe('The scopes of the project'),
})

const Task = z.object({
    name: z.string().describe('The name of the task to offload.'),
    affectedScopes: z.array(z.string()).describe('The scopes affected by the task.'),
})

const AcceptanceCriteria = z.object({
    criteria: z.string().describe('The acceptance criteria for the task.'),
    testCases: z.array(z.string()).describe('The test suites for the task.'),
})
