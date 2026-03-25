// ============================================================
// Run this ONCE to create your Stripe subscription product.
// Usage: node setup-stripe.js
// ============================================================

const readline = require("readline");

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, res));

async function main() {
  // Load .env if it exists
  try {
    const fs = require("fs");
    const env = fs.readFileSync(".env", "utf8");
    env.split("\n").forEach((line) => {
      const [key, ...val] = line.split("=");
      if (key && !key.startsWith("#")) process.env[key.trim()] = val.join("=").trim();
    });
  } catch (e) {}

  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey || secretKey.includes("xxxx")) {
    console.log("\n❌ Please set your STRIPE_SECRET_KEY in the .env file first.");
    console.log("   Get it from: https://dashboard.stripe.com/test/apikeys\n");
    rl.close();
    return;
  }

  const stripe = require("stripe")(secretKey);

  console.log("\n🔧 MCH01 Data Explorer — Stripe Product Setup\n");

  const productName = await ask('Product name (default: "MCH01 Data Explorer Access"): ');
  const name = productName.trim() || "MCH01 Data Explorer Access";

  const priceInput = await ask("Monthly price in USD (default: 29.99): ");
  const price = parseFloat(priceInput) || 29.99;

  console.log(`\nCreating product: "${name}" at $${price}/month...\n`);

  // Create the product
  const product = await stripe.products.create({
    name: name,
    description: "Monthly access to the MCH01 Data Explorer dashboard",
  });
  console.log(`✅ Product created: ${product.id}`);

  // Create the price
  const priceObj = await stripe.prices.create({
    product: product.id,
    unit_amount: Math.round(price * 100),
    currency: "usd",
    recurring: { interval: "month" },
  });
  console.log(`✅ Price created: ${priceObj.id}`);

  // Create a webhook endpoint for local testing
  console.log(`\n✅ Setup complete!\n`);
  console.log(`📋 Add this to your .env file:\n`);
  console.log(`   STRIPE_PRICE_ID=${priceObj.id}\n`);
  console.log(`📌 Next steps:`);
  console.log(`   1. Copy the STRIPE_PRICE_ID above into your .env file`);
  console.log(`   2. Run: npm start`);
  console.log(`   3. Open: http://localhost:3000\n`);
  console.log(`💳 Test card number: 4242 4242 4242 4242 (any future date, any CVC)\n`);

  rl.close();
}

main().catch((err) => {
  console.error("Error:", err.message);
  rl.close();
});
