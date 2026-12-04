// AWS Lambda entry point (behind a Lambda function URL). The Node.js runtime
// already includes the AWS SDK v3, so this deploys with no dependencies.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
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

// Neighborhood maps on demand: GET /hoods/at starts the map builder for that spot right away
// (an asynchronous invoke, not the queue: the queue is for the big-city list, so a city
// someone is looking at never waits behind it). BUILDER_FUNCTION is set by template.yaml.
const lambda = new LambdaClient({});
const hoods = process.env.BUILDER_FUNCTION
  ? createHoodsService({
      cells: dynamoCells({ client, tableName }),
      enqueue: (job) =>
        lambda.send(new InvokeCommand({ FunctionName: process.env.BUILDER_FUNCTION, InvocationType: 'Event', Payload: JSON.stringify(job) })),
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
