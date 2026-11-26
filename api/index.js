// Vercel serverless entry: the whole Express app runs as one function (see vercel.json rewrites).
module.exports = require('../server').app;
