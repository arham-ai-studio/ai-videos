'use strict';
// Vercel serverless entry: the same Express app as `npm start`.
const { createApp, loadConfig } = require('../server');
module.exports = createApp(loadConfig());
