// AWS Lambda entry point (behind a Lambda function URL). The Node.js runtime
// already includes the AWS SDK v3, so this deploys with no dependencies.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

import { createCacheService, dynamoLimiter, dynamoStore, lambdaAdapter } from './core.mjs';
import { createHoodsService, dynamoCells } from './hoods.mjs';

const tableName = process.env.TABLE_NAME;
// DYNAMODB_ENDPOINT is only for local testing against an emulator.
const ddb = new DynamoDBClient(process.env.DYNAMODB_ENDPOINT ? { endpoint: process.env.DYNAMODB_ENDPOINT } : {});
const doc = DynamoDBDocumentClient.from(ddb);
const client = {
  get: (params) => doc.send(new GetCommand(params)),
  put: (params) => doc.send(new PutCommand(params)),
  update: (params) => doc.send(new UpdateCommand(params)),
};
const log = (...args) => console.error(...args);

// Neighborhood maps on demand: GET /hoods/at queues a build (BUILD_QUEUE_URL is set by template.yaml).
const sqs = new SQSClient({});
const hoods = process.env.BUILD_QUEUE_URL
  ? createHoodsService({
      cells: dynamoCells({ client, tableName }),
      enqueue: (job) => sqs.send(new SendMessageCommand({ QueueUrl: process.env.BUILD_QUEUE_URL, MessageBody: JSON.stringify(job) })),
      dailyBuilds: Number(process.env.DAILY_BUILDS) || 40,
      log,
    })
  : null;

export const handler = lambdaAdapter(
  createCacheService({
    store: dynamoStore({ client, tableName }),
    limiter: dynamoLimiter({ client, tableName }),
    contactEmail: process.env.CONTACT_EMAIL || '',
    cacheDays: Number(process.env.CACHE_DAYS) || 30,
    log,
  }),
  hoods ? { '/hoods/at': (query) => hoods.handle(query) } : {},
);
