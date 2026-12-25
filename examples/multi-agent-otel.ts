/**
 * Copyright 2025 The Artinet Project
 * SPDX-License-Identifier: Apache-2.0
 *
 * Multi-agent A2A + OpenTelemetry example.
 *
 * Demonstrates two A2A agents communicating over HTTP with:
 * - `@artinet/sdk/otel` (`configureOtel` + `withSpan`) wired into SDK logging/tracing
 * - A deterministic `maxHops` guard to prevent unbounded delegation loops
 * - Ephemeral local ports and clean shutdown (no external API keys required)
 *
 * Run after `npm run build`:
 *   npx tsx examples/multi-agent-otel.ts
 */

import type { AddressInfo } from 'node:net';
import net from 'node:net';
import type { Server } from 'node:http';
import {
    A2A,
    configure,
    cr8,
    createMessenger,
    extractTextContent,
    logger,
} from '@artinet/sdk';
import { configureOtel, trace, withSpan } from '@artinet/sdk/otel';

const MAX_HOPS = 2;

function getFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address() as AddressInfo;
            srv.close(() => resolve(port));
        });
    });
}

function listenOn(app: { listen: (port: number, cb: () => void) => Server }, port: number): Promise<Server> {
    return new Promise((resolve) => {
        const server = app.listen(port, () => resolve(server));
    });
}

function closeServer(server: Server): Promise<void> {
    return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
    });
}

async function main(): Promise<void> {
    const tracer = trace.getTracer('artinet-multi-agent-example');

    configure({
        logger: configureOtel({ level: 'info' }),
    });

    const specialistPort = await getFreePort();
    const specialistUrl = `http://127.0.0.1:${specialistPort}/a2a`;
    const orchestratorPort = await getFreePort();
    const orchestratorUrl = `http://127.0.0.1:${orchestratorPort}/a2a`;

    // 1. Specialist Agent: reviews an architectural change request
    const specialistApp = cr8({
        name: 'Compliance Reviewer',
        description: 'Checks change requests for production readiness criteria',
        url: specialistUrl,
        version: '0.1.0',
        capabilities: { streaming: true },
        defaultInputModes: ['text'],
        defaultOutputModes: ['text'],
        skills: [
            {
                id: 'review-change',
                name: 'Review Change',
                description: 'Evaluates rollback, auditability, and PII scope',
                tags: ['governance', 'review'],
            },
        ],
    }, { basePath: '/a2a' }).text(async ({ content }) => {
        return withSpan(tracer, 'specialist.review', async (span) => {
            span.setAttribute('a2a.agent', 'compliance-reviewer');
            const lower = content.toLowerCase();
            const findings: string[] = [];
            if (!lower.includes('rollback')) findings.push('missing rollback plan');
            if (!lower.includes('audit')) findings.push('missing audit trail');
            return findings.length === 0
                ? 'APPROVED: change meets governance criteria.'
                : `NEEDS_REVISION: ${findings.join('; ')}.`;
        });
    }).server.app;

    const specialistServer = await listenOn(specialistApp, specialistPort);

    // 2. Orchestrator Agent: enforces hop budget and delegates to Specialist over A2A
    const orchestratorApp = cr8({
        name: 'Release Triage Orchestrator',
        description: 'Routes release checks to specialist A2A agents with hop limits',
        url: orchestratorUrl,
        version: '0.1.0',
        capabilities: { streaming: true },
        defaultInputModes: ['text'],
        defaultOutputModes: ['text'],
        skills: [
            {
                id: 'triage-release',
                name: 'Triage Release',
                description: 'Delegates release review to Compliance Reviewer',
                tags: ['orchestration', 'a2a'],
            },
        ],
    }, { basePath: '/a2a' }).text(async ({ content, context }) => {
        return withSpan(tracer, 'orchestrator.triage', async (span) => {
            const hop = Number((context.userMessage.metadata as Record<string, unknown> | undefined)?.hop ?? 0);
            span.setAttribute('a2a.hop', hop);
            if (hop >= MAX_HOPS) {
                return `REJECTED: max hop limit (${MAX_HOPS}) reached.`;
            }

            logger.info('Delegating release check to specialist', { specialistUrl, hop: hop + 1 });
            const specialistClient = await createMessenger({ baseUrl: specialistUrl });
            const reply = (await specialistClient.sendMessage(content)) as A2A.Task;
            const verdict = reply.status.message ? extractTextContent(reply.status.message) : 'No verdict';
            return `[Triaged -> Compliance Reviewer] ${verdict}`;
        });
    }).server.app;

    const orchestratorServer = await listenOn(orchestratorApp, orchestratorPort);

    try {
        const caller = await createMessenger({ baseUrl: orchestratorUrl });
        const prompt = 'Deploy payment service v2.1 with rollback procedure and audit logging.';
        console.log(`Caller -> ${prompt}`);

        for await (const update of caller.sendMessageStream(prompt)) {
            if ('status' in update && update.status.message) {
                const text = extractTextContent(update);
                console.log(`[${update.status.state}] ${text ?? ''}`);
            }
        }
    } finally {
        await closeServer(orchestratorServer);
        await closeServer(specialistServer);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
