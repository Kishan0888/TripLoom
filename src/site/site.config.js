// Website details to fill before launch. Empty values are hidden on the site (nothing is shown as a placeholder).
export const SITE = {
  name: 'TravoCloud',
  tagline: 'The operating system for Indian tour operators.',
  legalName: '',          // e.g. 'TravoCloud Technologies Pvt Ltd' (shown in the footer and legal pages)
  salesEmail: 'sales@travocloud.com',
  paymentsEmail: '',      // removed from the website
  supportEmail: '',       // optional separate support address
  whatsapp: '',           // digits with country code, e.g. '919800000000' (enables the WhatsApp button)
  phoneDisplay: '',       // removed from the website
  address: '',            // removed from the website
  linkedin: '',           // full URL
  instagram: '',          // full URL
  trialDays: 14,
};

// Where licensed clients point their CNAME (the server that hosts the app). Shown in the admin console.
export const BRAND_TARGET = 'connect.travocloud.com';

export const waLink = (msg = 'Hi, I’d like a demo of TravoCloud') =>
  SITE.whatsapp ? `https://wa.me/${SITE.whatsapp}?text=${encodeURIComponent(msg)}` : null;
