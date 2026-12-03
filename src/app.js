import express from 'express';
import cors from 'cors';
import env from './config/env.js';
import logger from './utils/logger.js';
import cookieParser from 'cookie-parser';


// Ruta para obtener negocio por número de WhatsApp
import businessByWhatsappRoutes from './routes/businessByWhatsapp.js';

// RUTAS PÚBLICAS (sin autenticación)
import publicRoutes from './routes/publicRoutes.js';

// ─── Routes ──────────────────────────────────────────────────────────────────
import fiscalRoutes          from './routes/fiscalRoutes.js';
import auditLogRoutes        from './routes/auditLogRoutes.js';
import securityRoutes        from './routes/security.js';
import usersRoutes           from './routes/users.js';
import cashRegisterRoutes    from './routes/cashRegister.js';
import businessStatusRoutes  from './routes/businessStatus.js';
import businessTypeRoutes_r  from './routes/businessTypeRoutes.js';
import authRoutes            from './routes/auth.js';
import registerRoutes        from './routes/register.js';
import blogRoutes from './routes/blogRoutes.js';


// ─── Admin routes (una por sección del sidebar) ───────────────────────────────
import adminDashboardRoutes  from './routes/admin/dashboard.js';
import adminRequestsRoutes   from './routes/admin/requests.js';
import adminbusinessTypesRoutes   from './routes/admin/businessTypes.js';
import adminBusinessesRoutes from './routes/admin/businesses.js';

import adminClientsRoutes    from './routes/admin/clients.js';
import adminModulesRoutes    from './routes/admin/modules.js';
import adminFeaturesRoutes   from './routes/admin/features.js';
import adminPaymentsRoutes   from './routes/admin/payments.js';
import payphoneRoutes        from './routes/payphone.js';
import adminEinvoicingRoutes from './routes/admin/einvoicing.js';
import adminReportsRoutes from './routes/admin/reports.js';
import adminUsersRoutes      from './routes/admin/users.js';
import adminRolesRoutes      from './routes/admin/roles.js';
import adminSettingsRoutes   from './routes/admin/settings.js';
import adminAuditRoutes      from './routes/admin/audit.js';
import adminTemplatesRoutes      from './routes/admin/templates.js';
import adminEmailTemplatesRoutes from './routes/admin/emailTemplates.js';
import adminVersionsRoutes from './routes/admin/versions.js';

import catalogRoutes         from './routes/catalog.js';
import navigationRoutes      from './routes/navigation.js';
import notificationsAdminRoutes from './routes/notificationsAdmin.js';
import subscriptionRoutes    from './routes/subscription.js';

import roleRoutes            from './routes/roleRoutes.js';
import fiscalConfigRoutes    from './routes/fiscalConfigRoutes.js';
import businessOwnersRoutes  from './routes/businessOwners.js';
import CustomersRoutes       from './routes/customers.js';
import productosRoutes       from './routes/productos.js';
import posGeneralRoutes from './routes/posGeneral.js';
import categoriesRoutes      from './routes/categoriesRoutes.js';
import ordenesRoutes         from './routes/ordenes.js';
import retailRoutes          from './routes/retail.js';
import posSettingsRoutes     from './routes/posSettings.js';
import discountsRoutes       from './routes/discountsRoutes.js';
import reportsRoutes         from './routes/reportsRoutes.js';
import salesRouter           from './routes/salesRouter.js';
import purchasesRouter       from './routes/purchasesRouter.js';
import hoursRouter           from './routes/hoursRouter.js';
import printRoutes           from './routes/print.js';
import einvoicingRoutes      from './routes/einvoicing.js';
import businessRoutes        from './routes/business.js';
import expensesRoutes        from './routes/expenses.js';
import graphRoutes           from './routes/graphRoutes.js';
import inventoryRoutes       from './routes/inventoryRoutes.js';
import suppliersRoutes       from './routes/suppliersRoutes.js';
import recipesRoutes         from './routes/recipesRoutes.js';
import rawMateriaPrimaRoutes from './routes/rawMaterials.js';
import employeesRoutes       from './routes/employeesRoutes.js';
import attendanceRoutes      from './routes/attendanceRoutes.js';
import payrollRoutes         from './routes/payrollRoutes.js';
import expensesCategoriesRoutes from './routes/expensesCategoriesRoutes.js';
import crmRoutes             from './routes/crmRoutes.js';
import dashboardRouter        from './routes/dashboardRouter.js';
import accountingRoutes            from './routes/accountingRoutes.js';
import accountingReceivableRoutes  from './routes/accountingReceivable.js';
import accountingPayableRoutes     from './routes/accountingPayable.js';
import pushRoutes                 from './routes/pushRoutes.js';
import scheduledNotificationsRoutes from './routes/scheduledNotificationsRoutes.js';
import notificationsEmailRoutes   from './routes/notificationsEmailRoutes.js';
import purchaseOrdersRoutes from './routes/purchaseOrders.js';
import purchaseReceiptsRoutes from './routes/purchaseReceipts.js';

import idonNewsRoutes         from './routes/idonNewsRoutes.js';

// ============================================================
// IMPORTAR RUTAS DE ODONTOLOGÍA - CONFIGURACIÓN
// ============================================================
import configuracionGeneralRoutes from './routes/odontologia/configuracionGeneralRoutes.js';
import especialistasRoutes from './routes/odontologia/especialistasRoutes.js';
import horariosTrabajoRoutes from './routes/odontologia/horariosTrabajoRoutes.js';
import gruposAgendasRoutes from './routes/odontologia/gruposAgendasRoutes.js';
import motivosConsultaRoutes from './routes/odontologia/motivosConsultaRoutes.js';
import agendasRoutes from './routes/odontologia/agendasRoutes.js';
import citasRoutes from './routes/odontologia/citasRoutes.js';
import pacientesRoutes from './routes/odontologia/pacientesRoutes.js';
import tratamientosRoutes from './routes/odontologia/tratamientosRoutes.js';
import plantillasRecetasRoutes from './routes/odontologia/plantillasRecetasRoutes.js';
import planesTratamientoRoutes from './routes/odontologia/planesTratamientoRoutes.js';
import odontogramasRoutes from './routes/odontologia/odontogramasRoutes.js';
import evolucionesRoutes from './routes/odontologia/evolucionesClinicasRoutes.js';
import ortodonciasRoutes from './routes/odontologia/ortodonciasRoutes.js';
import ortodonciasUploadRoutes from './routes/odontologia/ortodonciasUploadRoutes.js';
import periodontogramasRoutes from './routes/odontologia/periodontogramasRoutes.js';
import planPagosOrtodonciaRoutes from './routes/odontologia/planPagosOrtodonciaRoutes.js';
import cuotasOrtodonciaRoutes from './routes/odontologia/cuotasOrtodonciaRoutes.js';

// ─── Middleware ───────────────────────────────────────────────────────────────
import { authMiddleware, businessContextMiddleware, adminMiddleware } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';


const app = express();

// ─── Core middleware ──────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
const corsOptions = {
  origin: (origin, cb) => {
    // allow requests with no origin (mobile apps, curl, Render health checks)
    if (!origin) return cb(null, true);
    if (env.corsOrigin.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin not allowed — ${origin}`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-business-id', 'x-db-name'],
};
app.use(cors(corsOptions));
app.use(cookieParser());
app.options('*', cors(corsOptions));
app.use((req, res, next) => { logger.info(`${req.method} ${req.path}`); next(); });

// ─── Middleware groups ────────────────────────────────────────────────────────
const auth         = [authMiddleware];
const authBusiness = [authMiddleware, businessContextMiddleware];
const authAdmin    = [authMiddleware, adminMiddleware];

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'OK', timestamp: new Date().toISOString() }));

// ─── Rutas públicas ───────────────────────────────────────────────────────────
app.use('/api/auth',            authRoutes);
app.use('/api/register',        registerRoutes);
app.use('/api/catalog',         catalogRoutes);
app.use('/api/business-types',  businessTypeRoutes_r);
app.use('/api/security',        securityRoutes);
app.use('/api/audit-log',       auditLogRoutes);
app.use('/api/business-owners', businessOwnersRoutes);
app.use('/api/blog',            blogRoutes);

// ─── Rutas de negocio por WhatsApp ─────────────────────────────────────────────
app.use('/api/business_ws', businessByWhatsappRoutes);

app.use('/api/public', publicRoutes);

// ─── Ruta de configureación fiscal ─────────────────────────────────────────────────
app.use('/api/fiscal', fiscalRoutes);

// The PayPhone router is mounted before tenant-context routes. Its email endpoint
// enforces admin auth internally; the PayPhone callback must remain publicly reachable.
app.use('/api/payphone', payphoneRoutes);

// ─── Rutas autenticadas + contexto de negocio ─────────────────────────────────
app.use('/api/settings',            ...authBusiness, posSettingsRoutes);
app.use('/api/core/roles',          ...authBusiness, roleRoutes);
app.use('/api/core/users',          ...authBusiness, usersRoutes);
app.use('/api/pos/cash-register',   ...authBusiness, cashRegisterRoutes);


app.use('/api/navigation',          ...authBusiness, navigationRoutes);
app.use('/api/subscriptions',       ...authBusiness, subscriptionRoutes);
app.use('/api/customers',           ...authBusiness, CustomersRoutes);
app.use('/api/products',            ...authBusiness, productosRoutes);
app.use('/api/productos',           ...authBusiness, productosRoutes);
app.use('/api/pos-general',         ...authBusiness, posGeneralRoutes);
app.use('/api/categories',            ...authBusiness, categoriesRoutes);

app.use('/api/graphs',                ...authBusiness, graphRoutes);
app.use('/api/inventory',             ...authBusiness, inventoryRoutes);
// Incluye gestión de proveedores y precios/historiales por proveedor.
app.use('/api/suppliers',             ...authBusiness, suppliersRoutes);
app.use('/api/recipes',               ...authBusiness, recipesRoutes);
app.use('/api/raw-materials',         ...authBusiness, rawMateriaPrimaRoutes);
app.use('/api/employees',             ...authBusiness, employeesRoutes);
app.use('/api/attendance',            ...authBusiness, attendanceRoutes);
app.use('/api/payroll',               ...authBusiness, payrollRoutes);
app.use('/api/ordenes',               ...authBusiness, ordenesRoutes);
app.use('/api/retail',                ...authBusiness, retailRoutes);
app.use('/api/discounts',             ...authBusiness, discountsRoutes);
app.use('/api/crm',                   ...authBusiness, crmRoutes);
app.use('/api/dashboard',             ...authBusiness, dashboardRouter);
app.use('/api/accounting',            ...authBusiness, accountingRoutes);
app.use('/api/accounting-receivable', ...authBusiness, accountingReceivableRoutes);
app.use('/api/accounting-payable',    ...authBusiness, accountingPayableRoutes);
app.use('/api/notifications',         ...authBusiness, notificationsEmailRoutes);
app.use('/api/purchase-orders',       ...authBusiness, purchaseOrdersRoutes);
app.use('/api/purchase-receipts',     ...authBusiness, purchaseReceiptsRoutes);

app.use('/api/admin/idon-news',       idonNewsRoutes);
app.use('/api/admin/IdonNews',        idonNewsRoutes);

app.use('/api/reports',             ...authBusiness, reportsRoutes);
app.use('/api/print',               ...authBusiness, printRoutes);
app.use('/api/einvoicing',          ...authBusiness, einvoicingRoutes);
app.use('/api/business',            ...authBusiness, businessRoutes);
app.use('/api/sales',               ...authBusiness, salesRouter);
app.use('/api/purchases',           ...authBusiness, purchasesRouter);
app.use('/api/expenses',            ...authBusiness, expensesRoutes);
app.use('/api/expense-categories', ...authBusiness, expensesCategoriesRoutes);
app.use('/api/hours',               ...authBusiness, hoursRouter);
app.use('/api/business-status',     ...auth,         businessStatusRoutes);


// ============================================================
// RUTAS DE ODONTOLOGÍA
// ============================================================
app.use('/api/odontologia/configuracion-general', ...authBusiness, configuracionGeneralRoutes);
app.use('/api/odontologia/especialistas', ...authBusiness, especialistasRoutes);
app.use('/api/odontologia/horarios-trabajo', ...authBusiness, horariosTrabajoRoutes);
app.use('/api/odontologia/grupos-agendas', ...authBusiness, gruposAgendasRoutes);
app.use('/api/odontologia/motivos-consulta', ...authBusiness, motivosConsultaRoutes);
app.use('/api/odontologia/agendas', ...authBusiness, agendasRoutes);
app.use('/api/odontologia/pacientes', ...authBusiness, pacientesRoutes);
app.use('/api/odontologia/citas', ...authBusiness, citasRoutes);
app.use('/api/odontologia/tratamientos', ...authBusiness, tratamientosRoutes);
app.use('/api/odontologia/plantillas-recetas', ...authBusiness, plantillasRecetasRoutes);
app.use('/api/odontologia/planes-tratamiento', ...authBusiness, planesTratamientoRoutes);
app.use('/api/odontologia/odontogramas', ...authBusiness, odontogramasRoutes);
app.use('/api/odontologia/evoluciones', ...authBusiness, evolucionesRoutes);
app.use('/api/odontologia/periodontogramas', periodontogramasRoutes);
app.use('/api/odontologia/ortodoncias', ...authBusiness, ortodonciasRoutes);
app.use('/api/odontologia/ortodoncias/upload', ...authBusiness, ortodonciasUploadRoutes);
app.use('/api/odontologia/plan-pagos', ...authBusiness, planPagosOrtodonciaRoutes);
app.use('/api/odontologia/cuotas-ortodoncia', ...authBusiness, cuotasOrtodonciaRoutes);


// ─── Rutas de admin ─────────────────────────────
app.use('/api/admin', ...authAdmin, adminDashboardRoutes);  // General → Dashboard
app.use('/api/admin', ...authAdmin, adminRequestsRoutes);   // Negocios → Solicitudes
app.use('/api/admin', ...authAdmin, adminClientsRoutes);    // Negocios → Gestión de Clientes
app.use('/api/admin', ...authAdmin, adminModulesRoutes);    // Sistema  → Módulos
app.use('/api/admin', ...authAdmin, adminFeaturesRoutes);   // Sistema  → Funcionalidades
app.use('/api/admin', ...authAdmin, adminPaymentsRoutes);   // Comercial → Pagos
app.use('/api/admin', ...authAdmin, adminReportsRoutes);    // General → Reportes
app.use('/api/admin', ...authAdmin, adminEinvoicingRoutes); // Comercial → Facturación electrónica IDON
app.use('/api/admin', ...authAdmin, adminUsersRoutes);      // Usuarios → Gestión de Usuarios
app.use('/api/admin', ...authAdmin, adminRolesRoutes);      // Usuarios → Roles y Permisos
app.use('/api/admin', ...authAdmin, adminSettingsRoutes);   // Global   → Configuración
app.use('/api/admin', ...authAdmin, adminAuditRoutes);      // Global   → Auditoría
app.use('/api/admin', ...authAdmin, adminTemplatesRoutes);      // Sistema  → Plantillas de negocios
app.use('/api/admin', ...authAdmin, adminEmailTemplatesRoutes); // Comercial → Plantillas de Email
app.use('/api/admin', ...authAdmin, adminVersionsRoutes);      // Sistema   → Versiones de módulos
app.use('/api/admin/businesses', ...authAdmin, adminBusinessesRoutes); 
app.use('/api/admin/business-types',  ...authAdmin, adminbusinessTypesRoutes);  // Sistema → Tipos de Negocio


app.use('/api/admin/fiscal-config',   ...authAdmin, fiscalConfigRoutes);  // Global  → Config Fiscal
app.use('/api/notifications-admin',   ...authAdmin, notificationsAdminRoutes);

// Push + scheduled — must be AFTER admin routes so /api/admin/* isn't intercepted by businessContextMiddleware
app.use('/api',                       ...authBusiness, pushRoutes);
app.use('/api',                       ...authBusiness, scheduledNotificationsRoutes);



// ─── Error handlers ───────────────────────────────────────────────────────────
app.use(notFoundHandler);
app.use(errorHandler);

export default app;