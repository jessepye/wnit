// AWS Lambda entry point for the cost breaker (breaker.mjs). The Node.js runtime already
// includes the AWS SDK v3, so this deploys with no dependencies. template.yaml sets the
// environment and gives it permission to flip exactly these switches.
import { CloudFrontClient, GetDistributionConfigCommand, UpdateDistributionCommand } from '@aws-sdk/client-cloudfront';
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DisableRuleCommand, EnableRuleCommand, EventBridgeClient } from '@aws-sdk/client-eventbridge';
import {
  DeleteFunctionConcurrencyCommand,
  LambdaClient,
  PutFunctionConcurrencyCommand,
  UpdateEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

import { breakerHandler, createBreaker } from './breaker.mjs';

const env = process.env;
const STATE_KEY = 'breaker#state'; // one item in the cache table

const cloudwatch = new CloudWatchClient({});
const cloudwatchGlobal = new CloudWatchClient({ region: 'us-east-1' }); // CloudFront's counters
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const lambda = new LambdaClient({});
const events = new EventBridgeClient({});
const cloudfront = new CloudFrontClient({ region: 'us-east-1' });
const sns = new SNSClient({});

const aws = {
  async stats(metric, from, to, periodS) {
    const out = await (metric.global ? cloudwatchGlobal : cloudwatch).send(
      new GetMetricStatisticsCommand({
        Namespace: metric.ns,
        MetricName: metric.name,
        Dimensions: Object.entries(metric.dims).map(([Name, Value]) => ({ Name, Value })),
        StartTime: new Date(from),
        EndTime: new Date(to),
        Period: periodS,
        Statistics: ['Sum'],
      }),
    );
    return (out.Datapoints || []).map((d) => ({ t: new Date(d.Timestamp).getTime(), sum: d.Sum }));
  },
  async getState() {
    const out = await doc.send(new GetCommand({ TableName: env.TABLE_NAME, Key: { pk: STATE_KEY } }));
    return out.Item || null;
  },
  async putState(state) {
    await doc.send(new PutCommand({ TableName: env.TABLE_NAME, Item: { pk: STATE_KEY, ...state } }));
  },
  async setConcurrency(FunctionName, n) {
    if (n === null) await lambda.send(new DeleteFunctionConcurrencyCommand({ FunctionName }));
    else await lambda.send(new PutFunctionConcurrencyCommand({ FunctionName, ReservedConcurrentExecutions: n }));
  },
  async setMapping(UUID, on) {
    await lambda.send(new UpdateEventSourceMappingCommand({ UUID, Enabled: on }));
  },
  async setRule(Name, on) {
    await events.send(on ? new EnableRuleCommand({ Name }) : new DisableRuleCommand({ Name }));
  },
  async setCdn(Id, on) {
    const { DistributionConfig, ETag } = await cloudfront.send(new GetDistributionConfigCommand({ Id }));
    if (DistributionConfig.Enabled === on) return;
    await cloudfront.send(new UpdateDistributionCommand({ Id, IfMatch: ETag, DistributionConfig: { ...DistributionConfig, Enabled: on } }));
  },
  async notify(Subject, Message) {
    if (env.NEWS_TOPIC) await sns.send(new PublishCommand({ TopicArn: env.NEWS_TOPIC, Subject, Message }));
  },
};

export const handler = breakerHandler(
  createBreaker({
    aws,
    config: {
      functionName: env.AWS_LAMBDA_FUNCTION_NAME,
      tableName: env.TABLE_NAME,
      apiFunction: env.API_FUNCTION,
      apiConcurrency: Number(env.API_CONCURRENCY) || 0,
      apiMemoryMb: Number(env.API_MEMORY_MB) || 256,
      builderFunction: env.BUILDER_FUNCTION,
      builderMemoryMb: Number(env.BUILDER_MEMORY_MB) || 3008,
      builderMapping: env.BUILDER_MAPPING,
      seedRule: env.SEED_RULE,
      distributionId: env.DISTRIBUTION_ID,
      hourly: Number(env.HOURLY_LIMIT) || 0,
      daily: Number(env.DAILY_LIMIT) || 0,
      monthly: Number(env.MONTHLY_LIMIT) || 0,
    },
    log: (...args) => console.error(...args),
  }),
);
