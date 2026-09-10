import { app } from '../src/app.ts';

export default async (req: any, res: any) => {
  await app.ready();
  app.server.emit('request', req, res);
};