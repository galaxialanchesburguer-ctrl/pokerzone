import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SECRET_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return reply({ error: "Configuração do servidor incompleta." }, 500);
  const db = createClient(url, key, { auth: { persistSession: false } });

  if (req.method === "GET") {
    const slug = new URL(req.url).searchParams.get("slug")?.trim();
    if (!slug) return reply({ error: "Informe a loja." }, 400);
    const { data: tenant, error: te } = await db.from("astro_tenants")
      .select("id,name,slug,is_active,public_settings").eq("slug", slug).eq("is_active", true).maybeSingle();
    if (te || !tenant) return reply({ error: "Cardápio não encontrado." }, 404);
    const { data: categories, error: ce } = await db.from("astro_categories")
      .select("id,name,sort_order").eq("tenant_id", tenant.id).eq("is_active", true).order("sort_order");
    if (ce) return reply({ error: "Não foi possível carregar as categorias." }, 500);
    const visibleCategoryIds = (categories || []).map((category: any) => category.id);
    let products: any[] = [];
    if (visibleCategoryIds.length) {
      const { data, error: pe } = await db.from("astro_products")
        .select("id,category_id,name,description,image_url,price,is_available,is_featured,sort_order,options")
        .eq("tenant_id", tenant.id).eq("is_available", true).in("category_id", visibleCategoryIds).order("sort_order");
      if (pe) return reply({ error: "Não foi possível carregar os produtos." }, 500);
      products = data || [];
    }
    return reply({ store: { name: tenant.name, slug: tenant.slug, settings: tenant.public_settings || {} }, categories: categories || [], products });
  }

  if (req.method !== "POST") return reply({ error: "Método não permitido." }, 405);
  let body: any;
  try { body = await req.json(); } catch { return reply({ error: "Pedido inválido." }, 400); }
  const slug = String(body?.slug || "").trim();
  const customer = String(body?.customer_name || "").trim().slice(0, 100);
  const phone = String(body?.customer_phone || "").trim().slice(0, 30);
  const fulfillment = body?.fulfillment === "pickup" ? "pickup" : "delivery";
  const address = String(body?.delivery_address || "").trim().slice(0, 500);
  const payment = String(body?.payment_method || "").trim().slice(0, 40);
  const notes = String(body?.notes || "").trim().slice(0, 1000);
  const lines = Array.isArray(body?.items) ? body.items.slice(0, 30) : [];
  if (!slug || !customer || !phone || !payment || !lines.length || (fulfillment === "delivery" && !address))
    return reply({ error: "Confira nome, telefone, endereço, pagamento e itens do pedido." }, 400);

  const { data: tenant } = await db.from("astro_tenants")
    .select("id,name,public_settings").eq("slug", slug).eq("is_active", true).maybeSingle();
  if (!tenant) return reply({ error: "Loja não encontrada." }, 404);
  const settings = tenant.public_settings || {};
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(forwarded));
  const ipHash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
  const { count: recentAttempts, error: rateError } = await db.from("astro_public_order_attempts").select("id", { count: "exact", head: true }).eq("tenant_id", tenant.id).eq("ip_hash", ipHash).gte("created_at", new Date(Date.now() - 10 * 60 * 1000).toISOString());
  if (rateError) return reply({ error: "Não foi possível validar o pedido. Tente novamente." }, 503);
  if ((recentAttempts || 0) >= 5) return reply({ error: "Muitos pedidos enviados em pouco tempo. Aguarde alguns minutos." }, 429);
  const { error: attemptInsertError } = await db.from("astro_public_order_attempts").insert({ tenant_id: tenant.id, ip_hash: ipHash });
  if (attemptInsertError) return reply({ error: "Não foi possível validar o pedido. Tente novamente." }, 503);
  if (settings.store_open === false) return reply({ error: "A loja está fechada para novos pedidos." }, 409);
  if (fulfillment === "delivery" && settings.accept_delivery === false) return reply({ error: "A loja não está aceitando entregas." }, 409);
  if (fulfillment === "pickup" && settings.accept_pickup === false) return reply({ error: "A loja não está aceitando retirada." }, 409);

  const ids = [...new Set(lines.map((x: any) => String(x?.product_id || "")))].filter(Boolean);
  const { data: products, error: productError } = await db.from("astro_products")
    .select("id,category_id,name,price,is_available,options").eq("tenant_id", tenant.id).in("id", ids);
  if (productError || !products || products.length !== ids.length) return reply({ error: "Um ou mais produtos não estão disponíveis." }, 409);
  const { data: activeCategories, error: categoryError } = await db.from("astro_categories")
    .select("id").eq("tenant_id", tenant.id).eq("is_active", true);
  if (categoryError) return reply({ error: "Não foi possível validar as categorias do cardápio." }, 503);
  const activeCategoryIds = new Set((activeCategories || []).map((category: any) => String(category.id)));
  if (products.some((product: any) => !product.category_id || !activeCategoryIds.has(String(product.category_id))))
    return reply({ error: "Um ou mais produtos não estão mais disponíveis no cardápio." }, 409);

  const orderItems: any[] = [];
  let subtotal = 0;
  for (const line of lines) {
    const product = products.find((p: any) => p.id === String(line.product_id));
    const qty = Math.max(1, Math.min(20, Math.floor(Number(line.quantity) || 1)));
    if (!product || !product.is_available) return reply({ error: "Um produto do carrinho foi pausado. Atualize o cardápio." }, 409);
    const rawGroups = Array.isArray(product.options) ? product.options : [];
    const groups = rawGroups.length && rawGroups.every((g: any) => Array.isArray(g.options))
      ? rawGroups
      : rawGroups.length ? [{ id: "legacy-addons", name: "Adicionais", mode: "multiple", min: 0, max: rawGroups.length, options: rawGroups }] : [];
    const requestedGroups = Array.isArray(line.selections) ? line.selections : [];
    const selectedDetails: any[] = [];
    let extras = 0;
    for (const group of groups) {
      const submitted = requestedGroups.find((x: any) => String(x?.group_id) === String(group.id));
      const ids = submitted && Array.isArray(submitted.option_ids) ? submitted.option_ids.map(String) : [];
      const uniqueIds = [...new Set(ids)];
      const min = Math.max(0, Math.floor(Number(group.min) || 0));
      const max = Math.max(min, Math.floor(Number(group.max) || 0));
      if (uniqueIds.length < min || uniqueIds.length > max) return reply({ error: "Confira as escolhas obrigatórias de " + String(group.name || "uma opção") + "." }, 400);
      if (group.mode === "single" && uniqueIds.length > 1) return reply({ error: "Escolha apenas uma opção em " + String(group.name || "este grupo") + "." }, 400);
      const available = Array.isArray(group.options) ? group.options : [];
      const chosen = uniqueIds.map((id: string) => available.find((o: any) => String(o.id) === id)).filter(Boolean);
      if (chosen.length !== uniqueIds.length) return reply({ error: "Uma opção selecionada não está mais disponível. Atualize o cardápio." }, 409);
      for (const option of chosen) {
        const price = Math.max(0, Number(option.price) || 0);
        extras += price;
        selectedDetails.push({ group_id: group.id, group_name: group.name, id: option.id, name: option.name, price });
      }
    }
    if (requestedGroups.some((x: any) => !groups.some((g: any) => String(g.id) === String(x?.group_id)))) return reply({ error: "Uma escolha enviada não pertence a este produto." }, 400);
    const unit = Number(product.price) + extras;
    const total = unit * qty;
    subtotal += total;
    orderItems.push({ product_id: product.id, product_name: product.name, quantity: qty, unit_price: unit, total_price: total, options: selectedDetails });
  }
  if (subtotal < Math.max(0, Number(settings.minimum_order) || 0))
    return reply({ error: "O pedido não atingiu o valor mínimo da loja." }, 409);
  const deliveryFee = fulfillment === "pickup" ? 0 : Math.max(0, Number(settings.delivery_fee_flat) || 0);
  const { data: order, error: orderError } = await db.from("astro_orders").insert({
    tenant_id: tenant.id, source: "site", status: "received", customer_name: customer,
    customer_phone: phone, delivery_address: fulfillment === "pickup" ? "Retirada no local" : address,
    payment_method: payment, subtotal, delivery_fee: deliveryFee, discount: 0,
    total: subtotal + deliveryFee, notes: [fulfillment === "pickup" ? "RETIRADA" : "ENTREGA", notes].filter(Boolean).join(" · "),
  }).select("id,order_number,total").single();
  if (orderError || !order) return reply({ error: "Não foi possível registrar o pedido. Tente novamente." }, 500);
  const { error: itemError } = await db.from("astro_order_items").insert(orderItems.map(x => ({ ...x, order_id: order.id })));
  if (itemError) {
    await db.from("astro_orders").delete().eq("id", order.id).eq("tenant_id", tenant.id);
    return reply({ error: "Não foi possível concluir os itens do pedido. Tente novamente." }, 500);
  }

  // Todo pedido feito pelo site também cadastra ou atualiza o cliente da loja.
  const phoneDigits = phone.replace(/\\D/g, "");
  if (phoneDigits.length >= 8) {
    const { data: customerRows, error: customerLookupError } = await db.from("astro_customers")
      .select("id,phone").eq("tenant_id", tenant.id);
    if (customerLookupError) {
      await db.from("astro_orders").delete().eq("id", order.id).eq("tenant_id", tenant.id);
      return reply({ error: "Não foi possível salvar o cadastro do cliente. Tente novamente." }, 500);
    }
    const existingCustomer = (customerRows || []).find((row: any) =>
      String(row.phone || "").replace(/\\D/g, "") === phoneDigits
    );
    const customerData: any = { name: customer, phone: phoneDigits };
    if (fulfillment === "delivery" && address) customerData.address = address;
    let customerId = existingCustomer?.id || null;
    if (customerId) {
      const { error: customerUpdateError } = await db.from("astro_customers")
        .update(customerData).eq("id", customerId).eq("tenant_id", tenant.id);
      if (customerUpdateError) {
        await db.from("astro_orders").delete().eq("id", order.id).eq("tenant_id", tenant.id);
        return reply({ error: "Não foi possível atualizar o cadastro do cliente. Tente novamente." }, 500);
      }
    } else {
      const { data: newCustomer, error: customerInsertError } = await db.from("astro_customers")
        .insert({ ...customerData, tenant_id: tenant.id }).select("id").single();
      if (customerInsertError || !newCustomer) {
        await db.from("astro_orders").delete().eq("id", order.id).eq("tenant_id", tenant.id);
        return reply({ error: "Não foi possível cadastrar o cliente. Tente novamente." }, 500);
      }
      customerId = newCustomer.id;
    }
    const { error: linkError } = await db.from("astro_orders")
      .update({ customer_id: customerId }).eq("id", order.id).eq("tenant_id", tenant.id);
    if (linkError) {
      await db.from("astro_orders").delete().eq("id", order.id).eq("tenant_id", tenant.id);
      return reply({ error: "Não foi possível vincular o cliente ao pedido. Tente novamente." }, 500);
    }
  }
  return reply({ ok: true, order_number: order.order_number, total: order.total }, 201);
});
