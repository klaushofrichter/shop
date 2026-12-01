/**
 * Everything the process needs, in order: configuration, the SKU and source
 * files, both databases, the job runner, the app. Any configuration error
 * stops the start with the list of problems (variable names, never values).
 *
 * The checks against Printful (store, scopes, catalog) run in `ready()`; they
 * refuse to start only on a wrong answer, never on no answer (docs/design/06 §3).
 */
import type { Express } from 'express';
import sharp from 'sharp';
import { createApp } from './app';
import { loadSkus, loadSources, type SkuCatalog, type SourceConfig } from './catalog-config';
import { DAY, systemClock, type Clock } from './clock';
import { describeConfig, loadConfig, type Config } from './config';
import { openDatabases, type Databases } from './db';
import { registerCatalogJobs, scheduleSourceRefresh } from './catalog/jobs';
import { registerOfferJobs } from './catalog/offers';
import { FileStore } from './images/store';
import { JobRunner, RetryLater } from './jobs';
import { createSources } from './sources';
import { verifyIdentity } from './providers/checks';
import { ProviderStatus, registerMockupJob, registerProviderJobs, scheduleProviderJobs } from './providers/jobs';
import { PrintfulClient } from './providers/printful';
import { tracingFetch } from './providers/trace';
import { workerHealth } from './worker-health';
import { googleSignIn } from './admin/auth';
import { randomBytes } from 'node:crypto';
import { StripeClient } from './payments/stripe';
import { registerStripeEventJob } from './orders/webhooks';
import { registerSubmitJob } from './orders/submit';
import { onStripeEvent, registerRefundJobs, scheduleDeadlines } from './orders/refunds';
import { registerReconcileJob, scheduleReconcile } from './orders/reconcile';
import { registerPurgeJob, schedulePurge } from './orders/purge';
import { alertingLog, registerEmailJobs } from './email/jobs';
import { registerSesEventJob, scheduleSesEvents } from './email/events';
import { SesClient } from './email/ses';
import { SqsClient } from './email/sqs';
import { registerPrintfulEventJob } from './orders/fulfilment-events';

export interface Shop {
  config: Config;
  skus: SkuCatalog;
  sources: SourceConfig[];
  dbs: Databases;
  runner: JobRunner;
  app: Express;
  provider?: PrintfulClient;
  providerStatus?: ProviderStatus;
  /**
   * Checks that need the network, before the shop listens: Printful's store
   * and scopes. A wrong answer throws (the start is refused); no answer leaves
   * the provider unverified and the shop starts anyway (06 §3).
   */
  ready(): Promise<void>;
  stop(): void;
}

const baseLog = (line: Record<string, unknown>) => console.log(JSON.stringify(line));

export function startShop(env: NodeJS.ProcessEnv = process.env, clock: Clock = systemClock): Shop {
  const config = loadConfig(env);
  const skus = loadSkus(config.skusConfig, config.mode);
  const sources = loadSources(config.sourcesConfig);
  const dbs = openDatabases(config.dataDir, config.mode);
  // One image at a time and no cache of decoded pixels (docs/design/11 §1): the pod has 512 MiB.
  sharp.concurrency(1);
  sharp.cache(false);
  // Every `alert` line also queues an e-mail to Klaus (09 §2).
  const log = alertingLog(baseLog, dbs.orders, clock, { alertNewOrders: config.email.alertNewOrders });
  const runner = new JobRunner(dbs.orders, clock, log);
  const store = new FileStore(config.dataDir);
  const contentSources = createSources(sources, config.mode, undefined, config.mockSourceUrl);
  registerCatalogJobs(runner, {
    catalog: dbs.catalog,
    orders: dbs.orders,
    clock,
    sources: contentSources,
    sourceConfigs: sources,
    store,
    limits: { maxInputPixels: config.maxInputPixels },
    skus,
    log,
  });
  registerOfferJobs(runner, {
    catalog: dbs.catalog,
    orders: dbs.orders,
    clock,
    sources: contentSources,
    skus,
    store,
    limits: { maxInputPixels: config.maxInputPixels },
    registerFiles: !!config.printful.token,
    log,
  });
  if (config.sourcesRefresh) scheduleSourceRefresh(dbs.orders, clock, sources.map((s) => s.id));
  const startedAtMs = clock.now();
  const provider = config.printful.token ? new PrintfulClient({
        baseUrl: config.printful.baseUrl,
        token: config.printful.token,
        mayConfirm: config.mode !== 'test',
        // The go-live recording (14 §7.3): calls are traced until PRINTFUL_TRACE_UNTIL.
        fetch: config.printful.traceUntilMs
          ? tracingFetch(fetch, config.dataDir, clock, Math.min(config.printful.traceUntilMs, clock.now() + 7 * DAY))
          : undefined,
      }) : undefined;
  const stripe = config.stripe.secretKey ? new StripeClient({ apiBase: config.stripe.apiBase, secretKey: config.stripe.secretKey }) : undefined;
  // Status links (ADR-0037); mock mode without a secret gets a per-process one (links end with the process).
  const statusSecret = config.statusTokenSecret ?? randomBytes(32).toString('hex');
  // Everything about payments needs Stripe: refunds, deadlines, reconciliation, its events.
  const paymentDeps = stripe ? { orders: dbs.orders, clock, stripe, limits: config.limits, log } : undefined;
  if (stripe && paymentDeps) {
    const refundDeps = { orders: dbs.orders, clock, stripe, provider, delayNoticeMs: config.email.delayNoticeMs, log };
    registerRefundJobs(runner, refundDeps);
    scheduleDeadlines(dbs.orders, clock);
    registerReconcileJob(runner, {
      orders: dbs.orders, clock, stripe, provider, payment: paymentDeps, refunds: refundDeps,
      completeAfterShippedDays: config.fulfilment.completeAfterShippedDays, providerRetryWindowMs: config.fulfilment.providerRetryWindowMs, log,
    });
    scheduleReconcile(dbs.orders, clock);
    registerStripeEventJob(runner, paymentDeps, (type, id) => onStripeEvent(refundDeps, type, id));
  }
  registerPurgeJob(runner, { orders: dbs.orders, catalog: dbs.catalog, clock, mode: config.mode, stripe, provider, store, log });
  schedulePurge(dbs.orders, clock);
  // Submission (06 §4) needs Printful and Stripe; without them the job waits.
  if (provider && stripe) {
    registerSubmitJob(runner, {
      orders: dbs.orders, catalog: dbs.catalog, clock, provider, stripe, mode: config.mode, publicUrl: config.publicUrl,
      skus, quote: config.quote, fulfilment: config.fulfilment, log,
    });
  } else {
    runner.register('order.submit', { maxAttempts: 1_000_000, run: async () => { throw new RetryLater(6 * 60 * 60_000, 'Printful or Stripe is not configured'); } });
  }
  if (provider) registerPrintfulEventJob(runner, { orders: dbs.orders, clock, provider, log });
  const ses = config.email.ses ? new SesClient({ ...config.email.ses, clock }) : undefined;
  registerEmailJobs(runner, {
    orders: dbs.orders, clock, mode: config.mode, publicUrl: config.publicUrl, shopName: config.fulfilment.shopName,
    statusSecret, email: config.email, ses, log,
  });
  // ADR-0044: SES events from the queue, only where both the keys and the queue are configured.
  if (config.email.ses && config.email.eventsQueueUrl) {
    const { region, accessKeyId, secretAccessKey } = config.email.ses;
    // A short timeout: the runner runs one job at a time, and a missed minute costs nothing.
    const sqs = new SqsClient({ queueUrl: config.email.eventsQueueUrl, region, accessKeyId, secretAccessKey, clock, timeoutMs: 5_000 });
    registerSesEventJob(runner, { orders: dbs.orders, clock, sqs, log });
    scheduleSesEvents(dbs.orders, clock);
  }
  // Set once ready() has checked Printful's identity.
  let providerStatus: ProviderStatus | undefined;
  const app = createApp({
    workerHealth: () => workerHealth(dbs.orders, clock, { checkReconciliation: !!(stripe && provider), checkAlerts: !!(ses && config.email.alertTo), startedAtMs }),
    dataDir: config.dataDir,
    mockStripePages: config.mockStripePages,
    auth: {
      google:
        config.admin.googleClientId && config.admin.googleClientSecret && config.admin.googleRedirectUri
          ? googleSignIn(config.admin.googleClientId, config.admin.googleClientSecret, config.admin.googleRedirectUri)
          : undefined,
      cookieSecret: config.admin.cookieSecret,
      allowedEmails: config.admin.allowedEmails,
      clock,
      log,
    },
    admin: {
      catalog: dbs.catalog,
      orders: dbs.orders,
      clock,
      mode: config.mode,
      cookieSecret: config.admin.cookieSecret,
      allowedEmails: config.admin.allowedEmails,
      publicUrl: config.publicUrl,
      skus,
      storeLabel: config.mode,
      quote: config.quote,
    },
    webhooks: { orders: dbs.orders, clock, stripeWebhookSecret: config.stripe.webhookSecret, log },
    printfulWebhooks: {
      orders: dbs.orders,
      clock,
      secretHex: config.printful.webhookSecret,
      publicKey: config.printful.webhookPublicKey,
      storeId: () => providerStatus?.storeId,
      log,
    },
    publicSite: {
      catalog: dbs.catalog,
      orders: dbs.orders,
      clock,
      mode: config.mode,
      skus,
      sources,
      limits: config.limits,
      storeLabel: config.mode,
      // Visitor cookies are signed with COOKIE_SECRET; mock mode without one gets a per-process secret.
      secret: config.admin.cookieSecret ?? randomBytes(32).toString('hex'),
      previewGate: config.previewGate,
      previewKey: config.previewKey,
      adminSecret: config.admin.cookieSecret,
      allowedEmails: config.admin.allowedEmails,
      statusSecret,
      checkout: paymentDeps
        ? {
            ...paymentDeps,
            catalog: dbs.catalog,
            skus,
            storeLabel: config.mode,
            publicUrl: config.publicUrl,
            statusSecret,
            // Stripe Tax (ADR-0012): it taxes where Klaus is registered; the mock has its own tax table.
            automaticTax: true,
          }
        : undefined,
      quote: {
        settings: config.quote,
        provider,
        providerReady: () => !!providerStatus?.verified,
        log,
      },
    },
  });
  console.log(JSON.stringify({ level: 'info', msg: 'configuration', detail: describeConfig(config), skus: skus.skus.length, sources: sources.map((s) => s.id) }));
  const shop: Shop = {
    config,
    skus,
    sources,
    dbs,
    runner,
    app,
    provider,
    async ready() {
      if (!provider) {
        log({ level: 'warn', msg: 'no Printful token: provider jobs off' });
        return;
      }
      const verification = await verifyIdentity(provider, config.printful.expectedStore);
      const status = new ProviderStatus(clock, verification);
      shop.providerStatus = status;
      providerStatus = status;
      log({ level: verification.state === 'verified' ? 'info' : 'warn', msg: `Printful ${verification.state}` });
      const providerDeps = {
        provider,
        status,
        expectedStore: config.printful.expectedStore,
        storeLabel: config.mode,
        publicUrl: config.publicUrl,
        catalog: dbs.catalog,
        orders: dbs.orders,
        clock,
        skus,
        store,
        log,
      };
      registerProviderJobs(runner, providerDeps);
      registerMockupJob(runner, providerDeps);
      scheduleProviderJobs(dbs.orders, clock, status);
    },
    stop() {
      runner.stop();
      dbs.close();
    },
  };
  return shop;
}
