import assert from 'node:assert/strict';
import test from 'node:test';
import { hasNavigationFeature } from '../src/utils/navigationRows.js';

test('checks whether active navigation contains a module feature', () => {
  const modules = [{
    code: 'inbox',
    features: [{ code: 'inbox.view' }],
  }];

  assert.equal(hasNavigationFeature(modules, 'inbox', 'inbox.view'), true);
  assert.equal(hasNavigationFeature(modules, 'notifications', 'notifications.push'), false);
  assert.equal(hasNavigationFeature([], 'inbox', 'inbox.view'), false);
});
