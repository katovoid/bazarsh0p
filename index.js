'use strict';

/**
 * Точка входа для хостинга aclcloud (и любого Node.js-хостинга).
 * Запуск: node index.js либо npm start.
 */

const { createApp } = require('./server.js');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const app = createApp();

app.listen(PORT, HOST, function () {
  console.log('Базар Шоп запущен: http://' + HOST + ':' + PORT);
});
