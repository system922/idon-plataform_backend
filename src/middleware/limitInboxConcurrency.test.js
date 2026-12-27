import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import limitInboxConcurrency from './limitInboxConcurrency.js';

function createResponse() {
  const response = new EventEmitter();
  response.statusCode = null;
  response.headers = {};
  response.body = null;
  response.set = (name, value) => {
    response.headers[name] = value;
    return response;
  };
  response.status = code => {
    response.statusCode = code;
    return response;
  };
  response.json = body => {
    response.body = body;
    return response;
  };
  return response;
}

test('limits concurrent inbox requests per user and business until the response ends', () => {
  const nextCalls = [];
  const requests = Array.from({ length: 4 }, () => {
    const req = {
      user: { userId: 'owner-1', businessId: 'business-1' },
      headers: {},
    };
    const res = createResponse();
    limitInboxConcurrency(req, res, () => nextCalls.push(res));
    return res;
  });

  assert.equal(nextCalls.length, 4);
  const limitedResponse = createResponse();
  limitInboxConcurrency(
    { user: { userId: 'owner-1' }, headers: { 'x-business-id': 'business-1' } },
    limitedResponse,
    () => nextCalls.push(limitedResponse)
  );
  assert.equal(limitedResponse.statusCode, 429);
  assert.equal(limitedResponse.headers['Retry-After'], '1');

  requests[0].emit('finish');
  const releasedResponse = createResponse();
  limitInboxConcurrency(
    { user: { userId: 'owner-1', businessId: 'business-1' }, headers: {} },
    releasedResponse,
    () => nextCalls.push(releasedResponse)
  );
  assert.equal(nextCalls.length, 5);
  requests.slice(1).forEach(response => response.emit('finish'));
  releasedResponse.emit('finish');
});
