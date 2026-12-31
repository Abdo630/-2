import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { createServer as createViteServer } from 'vite';
import { db } from './src/db/index.ts';
import {
  categories,
  menuItems,
  orders,
  restaurantSettings,
  reviews,
} from './src/db/schema.ts';
import { ensureSeeded } from './src/db/seed.ts';
import { requireAdmin, requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import type { OrderItemSnapshot, OrderStatus } from './src/types/shared.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '1mb' }));

function isValidUrlOrLocal(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function serializeOrder(row: typeof orders.$inferSelect) {
  let items: OrderItemSnapshot[] = [];
  try {
    items = JSON.parse(row.itemsJson) as OrderItemSnapshot[];
  } catch {
    items = [];
  }
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    customerAddress: row.customerAddress,
    orderType: row.orderType as 'takeaway' | 'delivery',
    notes: row.notes,
    items,
    totalAmount: row.totalAmount,
    hasUnpricedItems: row.hasUnpricedItems,
    status: row.status as OrderStatus,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeReview(row: typeof reviews.$inferSelect) {
  return {
    id: row.id,
    authorName: row.authorName,
    rating: row.rating,
    comment: row.comment,
    highlightLabel: row.highlightLabel,
    isVisible: row.isVisible,
    createdAt: row.createdAt.toISOString(),
  };
}

function generateOrderNumber(): string {
  const now = new Date();
  const y = String(now.getFullYear()).slice(-2);
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `KB-${y}${m}${d}-${rand}`;
}

// ---------- Public Storefront API ----------

app.get('/api/store', async (_req, res) => {
  try {
    await ensureSeeded();

    const [settingsRows, catRows, itemRows, reviewRows] = await Promise.all([
      db.select().from(restaurantSettings).where(eq(restaurantSettings.id, 1)).limit(1),
      db.select().from(categories).orderBy(asc(categories.sortOrder), asc(categories.id)),
      db
        .select()
        .from(menuItems)
        .where(eq(menuItems.isAvailable, true))
        .orderBy(asc(menuItems.sortOrder), asc(menuItems.id)),
      db
        .select()
        .from(reviews)
        .where(eq(reviews.isVisible, true))
        .orderBy(desc(reviews.id)),
    ]);

    res.json({
      settings: settingsRows[0],
      categories: catRows.map((c) => ({
        id: c.id,
        nameAr: c.nameAr,
        slug: c.slug,
        sortOrder: c.sortOrder,
      })),
      menuItems: itemRows.map((m) => ({
        id: m.id,
        categoryId: m.categoryId,
        nameAr: m.nameAr,
        descriptionAr: m.descriptionAr,
        price: m.price,
        sizeLabel: m.sizeLabel,
        imageUrl: m.imageUrl,
        isFeatured: m.isFeatured,
        isAvailable: m.isAvailable,
        sortOrder: m.sortOrder,
      })),
      reviews: reviewRows.map(serializeReview),
    });
  } catch (error) {
    console.error('Failed to load store data:', error);
    res.status(500).json({ error: 'تعذر تحميل بيانات المطعم حالياً.' });
  }
});

const createOrderSchema = z.object({
  customerName: z.string().trim().min(2, 'يرجى إدخال اسم العميل').max(120),
  customerPhone: z.string().trim().min(7, 'يرجى إدخال رقم هاتف صحيح').max(30),
  customerAddress: z.string().trim().max(300).optional().default(''),
  orderType: z.enum(['takeaway', 'delivery']),
  notes: z.string().trim().max(500).optional().default(''),
  items: z
    .array(
      z.object({
        itemId: z.number().int().positive(),
        quantity: z.number().int().min(1).max(50),
      }),
    )
    .min(1, 'السلة فارغة')
    .max(50),
});

app.post('/api/orders', async (req, res) => {
  try {
    await ensureSeeded();

    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? 'بيانات الطلب غير مكتملة.',
      });
      return;
    }

    const { customerName, customerPhone, customerAddress, orderType, notes, items } = parsed.data;

    if (orderType === 'delivery' && customerAddress.trim().length < 4) {
      res.status(400).json({ error: 'يرجى إدخال عنوان التوصيل بالتفصيل.' });
      return;
    }

    const itemIds = [...new Set(items.map((i) => i.itemId))];
    const dbItems = await db
      .select()
      .from(menuItems)
      .where(inArray(menuItems.id, itemIds));

    const itemLookup: Record<number, typeof menuItems.$inferSelect> = {};
    for (const row of dbItems) {
      itemLookup[row.id] = row;
    }

    const snapshot: OrderItemSnapshot[] = [];
    let totalAmount = 0;
    let hasUnpricedItems = false;

    for (const reqItem of items) {
      const dbItem = itemLookup[reqItem.itemId];
      if (!dbItem || !dbItem.isAvailable) {
        res.status(400).json({
          error: 'أحد الأصناف المطلوبة غير متاح حالياً. يرجى تحديث القائمة.',
        });
        return;
      }

      if (dbItem.price === null || dbItem.price === undefined) {
        hasUnpricedItems = true;
      } else {
        totalAmount += dbItem.price * reqItem.quantity;
      }

      snapshot.push({
        itemId: dbItem.id,
        nameAr: dbItem.nameAr,
        sizeLabel: dbItem.sizeLabel,
        unitPrice: dbItem.price,
        quantity: reqItem.quantity,
      });
    }

    const orderNumber = generateOrderNumber();

    const [created] = await db
      .insert(orders)
      .values({
        orderNumber,
        customerName,
        customerPhone,
        customerAddress: orderType === 'delivery' ? customerAddress : '',
        orderType,
        notes,
        itemsJson: JSON.stringify(snapshot),
        totalAmount: hasUnpricedItems ? null : totalAmount,
        hasUnpricedItems,
        status: 'new',
      })
      .returning();

    res.status(201).json({ order: serializeOrder(created) });
  } catch (error) {
    console.error('Failed to create order:', error);
    res.status(500).json({ error: 'تعذر حفظ الطلب حالياً. يرجى المحاولة مرة أخرى.' });
  }
});

// ---------- Auth Info ----------

app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
  res.json({
    user: {
      uid: req.appUser!.uid,
      email: req.appUser!.email,
      displayName: req.appUser!.displayName,
      role: req.appUser!.role,
    },
  });
});

// ---------- Admin Dashboard API (All Protected) ----------

app.get('/api/admin/overview', requireAdmin, async (_req, res) => {
  try {
    await ensureSeeded();

    const [allOrders, catRows, itemRows, reviewRows, settingsRows] = await Promise.all([
      db.select().from(orders).orderBy(desc(orders.createdAt)),
      db.select().from(categories).orderBy(asc(categories.sortOrder), asc(categories.id)),
      db.select().from(menuItems).orderBy(asc(menuItems.sortOrder), asc(menuItems.id)),
      db.select().from(reviews).orderBy(desc(reviews.id)),
      db.select().from(restaurantSettings).where(eq(restaurantSettings.id, 1)).limit(1),
    ]);

    let newOrders = 0;
    let preparingOrders = 0;
    let deliveredOrders = 0;
    let cancelledOrders = 0;
    let confirmedRevenue = 0;
    let pricedOrdersCount = 0;

    for (const o of allOrders) {
      if (o.status === 'new') newOrders++;
      if (o.status === 'preparing') preparingOrders++;
      if (o.status === 'delivered') deliveredOrders++;
      if (o.status === 'cancelled') cancelledOrders++;
      if (o.status !== 'cancelled' && o.totalAmount !== null) {
        confirmedRevenue += o.totalAmount;
        pricedOrdersCount++;
      }
    }

    res.json({
      stats: {
        totalOrders: allOrders.length,
        newOrders,
        preparingOrders,
        deliveredOrders,
        cancelledOrders,
        confirmedRevenue,
        pricedOrdersCount,
        menuItemsCount: itemRows.length,
        categoriesCount: catRows.length,
      },
      orders: allOrders.map(serializeOrder),
      categories: catRows.map((c) => ({
        id: c.id,
        nameAr: c.nameAr,
        slug: c.slug,
        sortOrder: c.sortOrder,
      })),
      menuItems: itemRows.map((m) => ({
        id: m.id,
        categoryId: m.categoryId,
        nameAr: m.nameAr,
        descriptionAr: m.descriptionAr,
        price: m.price,
        sizeLabel: m.sizeLabel,
        imageUrl: m.imageUrl,
        isFeatured: m.isFeatured,
        isAvailable: m.isAvailable,
        sortOrder: m.sortOrder,
      })),
      reviews: reviewRows.map(serializeReview),
      settings: settingsRows[0],
    });
  } catch (error) {
    console.error('Failed to load admin overview:', error);
    res.status(500).json({ error: 'تعذر تحميل بيانات لوحة التحكم.' });
  }
});

// Categories CRUD
const categoryUpdateSchema = z.object({
  nameAr: z.string().trim().min(2).max(80).optional(),
  slug: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .regex(/^[a-z0-9-]+$/, 'المعرف يجب أن يحتوي على حروف إنجليزية صغيرة وأرقام وشرطة فقط')
    .optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});

const categorySchema = z.object({
  nameAr: z.string().trim().min(2).max(80),
  slug: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .regex(/^[a-z0-9-]+$/, 'المعرف يجب أن يحتوي على حروف إنجليزية صغيرة وأرقام وشرطة فقط'),
  sortOrder: z.number().int().min(0).max(999).optional().default(0),
});

app.post('/api/admin/categories', requireAdmin, async (req, res) => {
  try {
    const parsed = categorySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'بيانات القسم غير صحيحة.' });
      return;
    }
    const [created] = await db.insert(categories).values(parsed.data).returning();
    res.status(201).json({ category: created });
  } catch (error) {
    console.error('Failed to create category:', error);
    res.status(500).json({ error: 'تعذر إضافة القسم. ربما المعرف مستخدم بالفعل.' });
  }
});

app.put('/api/admin/categories/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'معرف قسم غير صحيح.' });
      return;
    }
    const parsed = categoryUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'بيانات القسم غير صحيحة.' });
      return;
    }
    const [updated] = await db
      .update(categories)
      .set(parsed.data)
      .where(eq(categories.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'القسم غير موجود.' });
      return;
    }
    res.json({ category: updated });
  } catch (error) {
    console.error('Failed to update category:', error);
    res.status(500).json({ error: 'تعذر تعديل القسم.' });
  }
});

app.delete('/api/admin/categories/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'معرف قسم غير صحيح.' });
      return;
    }
    const [deleted] = await db
      .delete(categories)
      .where(eq(categories.id, id))
      .returning();
    if (!deleted) {
      res.status(404).json({ error: 'القسم غير موجود.' });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Failed to delete category:', error);
    res.status(500).json({ error: 'تعذر حذف القسم.' });
  }
});

// Menu Items CRUD
const menuItemUpdateSchema = z.object({
  categoryId: z.number().int().positive().optional(),
  nameAr: z.string().trim().min(2).max(120).optional(),
  descriptionAr: z.string().trim().max(400).optional(),
  price: z.number().int().min(1).max(10000).nullable().optional(),
  sizeLabel: z.string().trim().max(40).optional(),
  imageUrl: z
    .string()
    .trim()
    .max(600)
    .refine(isValidUrlOrLocal, 'رابط الصورة غير صالح')
    .optional(),
  isFeatured: z.boolean().optional(),
  isAvailable: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});

const menuItemSchema = z.object({
  categoryId: z.number().int().positive(),
  nameAr: z.string().trim().min(2).max(120),
  descriptionAr: z.string().trim().max(400).optional().default(''),
  price: z.number().int().min(1).max(10000).nullable().optional(),
  sizeLabel: z.string().trim().max(40).optional().default(''),
  imageUrl: z
    .string()
    .trim()
    .max(600)
    .refine(isValidUrlOrLocal, 'رابط الصورة غير صالح')
    .optional()
    .default(''),
  isFeatured: z.boolean().optional().default(false),
  isAvailable: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(0).max(999).optional().default(0),
});

app.post('/api/admin/menu-items', requireAdmin, async (req, res) => {
  try {
    const parsed = menuItemSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'بيانات الصنف غير صحيحة.' });
      return;
    }
    const [created] = await db
      .insert(menuItems)
      .values({
        ...parsed.data,
        price: parsed.data.price ?? null,
        updatedAt: new Date(),
      })
      .returning();
    res.status(201).json({ menuItem: created });
  } catch (error) {
    console.error('Failed to create menu item:', error);
    res.status(500).json({ error: 'تعذر إضافة الصنف.' });
  }
});

app.put('/api/admin/menu-items/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'معرف صنف غير صحيح.' });
      return;
    }
    const parsed = menuItemUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'بيانات الصنف غير صحيحة.' });
      return;
    }
    const [updated] = await db
      .update(menuItems)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(menuItems.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'الصنف غير موجود.' });
      return;
    }
    res.json({ menuItem: updated });
  } catch (error) {
    console.error('Failed to update menu item:', error);
    res.status(500).json({ error: 'تعذر تعديل الصنف.' });
  }
});

app.delete('/api/admin/menu-items/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'معرف صنف غير صحيح.' });
      return;
    }
    const [deleted] = await db
      .delete(menuItems)
      .where(eq(menuItems.id, id))
      .returning();
    if (!deleted) {
      res.status(404).json({ error: 'الصنف غير موجود.' });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Failed to delete menu item:', error);
    res.status(500).json({ error: 'تعذر حذف الصنف.' });
  }
});

// Orders status update
const orderStatusSchema = z.object({
  status: z.enum(['new', 'preparing', 'ready', 'delivered', 'cancelled']),
});

app.patch('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'معرف طلب غير صحيح.' });
      return;
    }
    const parsed = orderStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'حالة الطلب غير صحيحة.' });
      return;
    }
    const [updated] = await db
      .update(orders)
      .set({ status: parsed.data.status, updatedAt: new Date() })
      .where(eq(orders.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'الطلب غير موجود.' });
      return;
    }
    res.json({ order: serializeOrder(updated) });
  } catch (error) {
    console.error('Failed to update order status:', error);
    res.status(500).json({ error: 'تعذر تحديث حالة الطلب.' });
  }
});

// Reviews CRUD
const reviewUpdateSchema = z.object({
  authorName: z.string().trim().min(2).max(100).optional(),
  rating: z.number().int().min(1).max(5).optional(),
  comment: z.string().trim().min(3).max(500).optional(),
  highlightLabel: z.string().trim().max(60).optional(),
  isVisible: z.boolean().optional(),
});

const reviewSchema = z.object({
  authorName: z.string().trim().min(2).max(100),
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().min(3).max(500),
  highlightLabel: z.string().trim().max(60).optional().default(''),
  isVisible: z.boolean().optional().default(true),
});

app.post('/api/admin/reviews', requireAdmin, async (req, res) => {
  try {
    const parsed = reviewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'بيانات المراجعة غير صحيحة.' });
      return;
    }
    const [created] = await db.insert(reviews).values(parsed.data).returning();
    res.status(201).json({ review: serializeReview(created) });
  } catch (error) {
    console.error('Failed to create review:', error);
    res.status(500).json({ error: 'تعذر إضافة المراجعة.' });
  }
});

app.put('/api/admin/reviews/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'معرف مراجعة غير صحيح.' });
      return;
    }
    const parsed = reviewUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'بيانات المراجعة غير صحيحة.' });
      return;
    }
    const [updated] = await db
      .update(reviews)
      .set(parsed.data)
      .where(eq(reviews.id, id))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'المراجعة غير موجودة.' });
      return;
    }
    res.json({ review: serializeReview(updated) });
  } catch (error) {
    console.error('Failed to update review:', error);
    res.status(500).json({ error: 'تعذر تعديل المراجعة.' });
  }
});

app.delete('/api/admin/reviews/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'معرف مراجعة غير صحيح.' });
      return;
    }
    const [deleted] = await db
      .delete(reviews)
      .where(eq(reviews.id, id))
      .returning();
    if (!deleted) {
      res.status(404).json({ error: 'المراجعة غير موجودة.' });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Failed to delete review:', error);
    res.status(500).json({ error: 'تعذر حذف المراجعة.' });
  }
});

// Restaurant Settings Update
const settingsSchema = z.object({
  nameAr: z.string().trim().min(2).max(100),
  nameEn: z.string().trim().min(2).max(100),
  slogan: z.string().trim().min(2).max(180),
  address: z.string().trim().min(4).max(240),
  phone: z.string().trim().min(5).max(40),
  whatsappNumber: z.string().trim().min(5).max(40),
  plusCode: z.string().trim().max(80),
  workingHours: z.string().trim().min(3).max(200),
  avgPriceRange: z.string().trim().max(100),
  ratingScore: z.string().trim().max(10),
  reviewCount: z.number().int().min(0).max(1000000),
  servicesText: z.string().trim().max(240),
  mapsSearchQuery: z.string().trim().max(200),
  directionsUrl: z
    .string()
    .trim()
    .max(500)
    .refine(isValidUrlOrLocal, 'رابط الاتجاهات غير صالح'),
});

app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    await ensureSeeded();
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'بيانات المطعم غير صحيحة.' });
      return;
    }
    const [updated] = await db
      .update(restaurantSettings)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(restaurantSettings.id, 1))
      .returning();
    if (!updated) {
      res.status(404).json({ error: 'بيانات المطعم غير موجودة.' });
      return;
    }
    res.json({ settings: updated });
  } catch (error) {
    console.error('Failed to update settings:', error);
    res.status(500).json({ error: 'تعذر حفظ بيانات المطعم.' });
  }
});

// Keep sql import checked cleanly
app.get('/api/health', async (_req, res) => {
  res.json({ ok: true });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Koshary Belal server running on port ${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
