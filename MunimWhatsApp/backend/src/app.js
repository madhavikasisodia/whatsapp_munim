import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { env } from './config/env.js';
import { ApiError } from './utils/ApiError.js';
import { internalAuth } from './middleware/internalAuth.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import userRoutes from './routes/user.routes.js';
import transactionRoutes from './routes/transaction.routes.js';
import recordRoutes from './routes/record.routes.js';
import balanceRoutes from './routes/balance.routes.js';
import confirmationRoutes from './routes/confirmation.routes.js';
import healthRoutes from './routes/health.routes.js';
import whatsappRoutes from './routes/whatsapp.routes.js';
import serverBResultRoutes from './routes/serverBResult.routes.js';

export const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || env.CORS_ORIGINS.includes(origin)) return callback(null, true);
    return callback(new ApiError(403, 'CORS_ORIGIN_DENIED', 'Origin is not allowed by CORS.'));
  }
}));
app.use(express.json({ limit: '100kb' }));
app.use(rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({
    error: { code: 'RATE_LIMITED', message: 'Too many requests.' }
  })
}));

app.use('/api/health', healthRoutes);
app.use(env.SERVER_B_RESULT_CALLBACK_PATH, internalAuth, serverBResultRoutes);
app.use('/api/whatsapp', internalAuth, whatsappRoutes);
app.use('/api/internal', internalAuth);
app.use('/api/internal/users', userRoutes);
app.use('/api/internal/transactions', transactionRoutes);
app.use('/api/internal/records', recordRoutes);
app.use('/api/internal/balances', balanceRoutes);
app.use('/api/internal/confirm', confirmationRoutes);

app.use(notFoundHandler);
app.use(errorHandler);
