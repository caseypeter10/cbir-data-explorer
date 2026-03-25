# Get these from https://dashboard.stripe.com/apikeys
STRIPE_SECRET_KEY=sk_test_51TCo3DPiyBPLtMucKO2HX4KSCpGVWLaIZAUggpMQeJlIVoR17OQeB7HuCLzLmQmQSQ5pf2CTKhrM0MhaoE7CEAJo009rm0Lgcn
STRIPE_PUBLISHABLE_KEY=pk_test_51TCo3DPiyBPLtMucMdB9SS2X4A6PgMjWNzOflYI3dx5VNZhSLrzGtoIXG3DTuAjDDIbl5K6JD601IluNih7gIoIx00gX7RP857

# After creating your product (see setup instructions), paste the price ID here
STRIPE_PRICE_ID=price_xxxxxxxxxxxxxxxxxxxxxxxxx

# This gets set automatically when you run: node setup-stripe.js
STRIPE_WEBHOOK_SECRET=whsec_xxxxxxxxxxxxxxxxxxxxxxxxx

# Random string used to sign login cookies — change this to anything random
JWT_SECRET=plumbPudding

# Your domain (for local dev)
APP_URL=http://localhost:3000

# Port
PORT=3000
