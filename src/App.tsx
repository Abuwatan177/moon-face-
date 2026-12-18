import Navbar from './components/Navbar';
import EditorialHero from './components/EditorialHero';
import Collections from './components/Collections';
import Benefits from './components/Benefits';
import Footer from './components/Footer';
import { lazy, Suspense, useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { ShoppingBag } from 'lucide-react';
import ProductShowcase from './components/ProductShowcase';
import ReelsSection from './components/ReelsSection';
import FeedbackSection from './components/FeedbackSection';
import LiveSocialProof from './components/LiveSocialProof';
import ScrollToTopButton from './components/ScrollToTopButton';
import PullToRefresh from './components/PullToRefresh';
import SpecialOffers from './components/SpecialOffers';
import SpinWheel from './components/SpinWheel';
import type { CartItem } from './components/CartDrawer';
import { useAuth } from './context/AuthContext';
import { defaultProducts, type Product } from './data/products';
import { deleteStoredMedia, loadArchivedProducts, loadProducts, loadSiteContent, saveProducts as persistProducts, saveSiteContent as persistSiteContent } from './lib/api';
import { defaultSiteContent, type SiteContent } from './data/siteContent';
import { normalizeProductType, useLanguage } from './i18n';
import { playStoreSound } from './utils/storeSounds';
import { toWebpStorageUrl } from './utils/media';
import { getProductImageUrl, getProductImageUrls } from './utils/productImages';
import LegalPage from './components/LegalPage';
import PromotionBar from './components/PromotionBar';

export type WishlistItem = Product & { selectedColor: string };

const CartDrawer = lazy(() => import('./components/CartDrawer'));
const AccountPanel = lazy(() => import('./components/AccountPanel'));

function isRetiredBundledMedia(source: string) {
  try {
    const pathname = new URL(source, 'https://moon-face.invalid').pathname;
    return /^\/media\/hijab-[^/]+\.(?:jpe?g|mp4)$/i.test(pathname) || pathname === '/media/moon-face-logo.svg';
  } catch {
    return false;
  }
}

const normalizeProducts = (items: unknown): Product[] => {
  if (!Array.isArray(items)) return [];

  return items
    .filter((item): item is Partial<Product> => Boolean(item && typeof item === 'object'))
    .map((product) => {
      const images = Array.isArray(product.images)
        ? product.images.map((entry) => {
          const item = entry && typeof entry === 'object' ? entry as { color?: unknown; img?: unknown } : null;
          return { color: typeof item?.color === 'string' ? item.color : '', img: getProductImageUrl(item?.img ?? entry) };
        }).filter((image) => image.img && !isRetiredBundledMedia(image.img))
        : [];
      const colors = Array.isArray(product.colors)
        ? product.colors.filter((color): color is Product['colors'][number] => Boolean(color?.name)).map((color) => ({
          ...color,
          image: getProductImageUrl(color.image) && !isRetiredBundledMedia(getProductImageUrl(color.image)) ? getProductImageUrl(color.image) : '',
          images: getProductImageUrls(color.images).filter((image) => !isRetiredBundledMedia(image)),
          media: Array.isArray(color.media)
            ? color.media.map((media) => ({ ...media, url: getProductImageUrl(media.url) })).filter((media) => media.url && !isRetiredBundledMedia(media.url))
            : [],
        }))
        : images.map((image) => ({ name: image.color, available: true, image: image.img }));
      const productImage = getProductImageUrl(product.image);
      const image = (productImage && !isRetiredBundledMedia(productImage) ? productImage : '') || images[0]?.img || colors[0]?.image || '';
      const storedProductType = typeof product.productType === 'string' ? product.productType.trim() : '';
      const knownDefaultProduct = defaultProducts.find((item) => item.id === Number(product.id) && item.name === product.name);
      const productType = (!storedProductType || normalizeProductType(storedProductType) === 'hijabs') && knownDefaultProduct
        ? knownDefaultProduct.productType
        : storedProductType || undefined;

      return {
        ...product,
        id: Number(product.id),
        name: String(product.name || `Product ${product.id || ''}`).trim(),
        nameAr: String(product.nameAr || product.name || '').trim(),
        category: String(product.category || product.name || '').trim(),
        productType,
        image,
        images: images.length ? images : image ? [{ color: product.colorName || '', img: image }] : [],
        media: Array.isArray(product.media)
          ? product.media.filter((media): media is NonNullable<Product['media']>[number] => Boolean(media && (media.type === 'image' || media.type === 'video') && media.url) && !isRetiredBundledMedia(media.url))
          : [],
        colors,
        sizes: [],
      } as Product;
    })
    .filter((product) => Number.isFinite(product.id));
};

function readStored<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) as T : fallback;
  } catch {
    return fallback;
  }
}

function restoreCart(): CartItem[] {
  const stored = readStored<Array<CartItem & { selectedSize?: string }>>('moon-face-cart', []);
  const lines = new Map<string, CartItem>();
  stored.forEach(({ selectedSize: _selectedSize, ...item }) => {
    const lineId = `${item.id}:${item.selectedColor}`;
    const existing = lines.get(lineId);
    lines.set(lineId, { ...item, lineId, quantity: (existing?.quantity || 0) + item.quantity });
  });
  return [...lines.values()];
}

function restoreWishlist(): WishlistItem[] {
  return readStored<Array<WishlistItem & { selectedSize?: string }>>('moon-face-wishlist', [])
    .map(({ selectedSize: _selectedSize, ...item }) => item);
}

function writeStored(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be unavailable in private browsing or restricted webviews.
  }
}

function readInitialProducts(): Product[] {
  const cached = readStored<unknown | undefined>('moon-face-products-cache', undefined);
  if (cached !== undefined) return normalizeProducts(cached).filter((product) => product.isArchived !== true);
  const catalog = readStored<unknown | undefined>('moon-face-products', undefined);
  if (catalog !== undefined) return normalizeProducts(catalog).filter((product) => product.isArchived !== true);
  return normalizeProducts(defaultProducts).sort((first, second) => second.id - first.id);
}

function readCartSessionId() {
  const saved = readStored<string | null>('moon-face-cart-session-id', null);
  if (saved) return saved;
  const sessionId = crypto.randomUUID();
  writeStored('moon-face-cart-session-id', sessionId);
  return sessionId;
}

function collectStoredMedia(value: unknown, media = new Set<string>()): Set<string> {
  if (typeof value === 'string' && (value.startsWith('local-media:') || value.includes('/storage/v1/object/public/store-media/'))) media.add(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStoredMedia(item, media));
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => collectStoredMedia(item, media));
  return media;
}

const mergeSiteContent = (value: Partial<SiteContent> | null | undefined): SiteContent => {
  const productTypes = Array.isArray(value?.productTypes)
    ? value.productTypes.filter((type): type is string => typeof type === 'string' && type.trim().length > 0)
      .filter((type) => normalizeProductType(type) !== 'hijabs')
    : [];
  const productTypeCovers = Object.fromEntries(Object.entries(value?.productTypeCovers || {}).map(([type, cover]) => [type, {
    image: typeof cover?.image === 'string' && !isRetiredBundledMedia(cover.image) ? cover.image : '',
    positionX: Number.isFinite(cover?.positionX) ? Math.min(100, Math.max(0, cover.positionX)) : 50,
    positionY: Number.isFinite(cover?.positionY) ? Math.min(100, Math.max(0, cover.positionY)) : 50,
    zoom: Number.isFinite(cover?.zoom) ? Math.min(180, Math.max(100, cover.zoom)) : 100,
  }]));
  const savedHeroMedia = Array.isArray(value?.hero?.media)
    ? value.hero.media.filter((media) => (media.type === 'image' || media.type === 'video') && Boolean(media.url) && !isRetiredBundledMedia(media.url))
    : [];
  const savedTutorialEntries = Array.isArray(value?.tutorials?.entries)
    ? value.tutorials.entries.filter((entry) => (entry.type === 'image' || entry.type === 'video') && Boolean(entry.url) && !isRetiredBundledMedia(entry.url))
      .map((entry) => ({ ...entry, title: String(entry.title || ''), description: String(entry.description || '') }))
    : [];
  const tutorialsConfigured = value?.tutorialsConfigured === true;
  const tutorialEntries = tutorialsConfigured || savedTutorialEntries.length
    ? savedTutorialEntries
    : defaultSiteContent.tutorials.entries;
  const savedReelsEntries = Array.isArray(value?.reels?.entries)
    ? value.reels.entries.filter((entry) => Boolean(entry?.url) && !isRetiredBundledMedia(entry.url) && Number.isFinite(Number(entry.productId)))
      .map((entry) => ({ id: String(entry.id || entry.url), url: String(entry.url), productId: Number(entry.productId), caption: String(entry.caption || '') }))
    : [];
  const reelsConfigured = value?.reelsConfigured === true;
  const reelsEntries = reelsConfigured || savedReelsEntries.length ? savedReelsEntries : defaultSiteContent.reels.entries;
  const collectionVideoUrl = typeof value?.collectionVideo?.url === 'string' && !isRetiredBundledMedia(value.collectionVideo.url)
    ? value.collectionVideo.url.trim()
    : '';
  const heroImage = value?.hero?.image && !isRetiredBundledMedia(value.hero.image) ? value.hero.image : defaultSiteContent.hero.image;
  const heroMedia = savedHeroMedia.length
    ? [...savedHeroMedia]
    : heroImage ? [{ type: 'image' as const, url: heroImage }] : [];
  if (!heroMedia.some((media) => media.type === 'image') && heroImage) heroMedia.unshift({ type: 'image', url: heroImage });

  return {
    ...defaultSiteContent,
    ...(value && typeof value === 'object' ? value : {}),
    offersEnabled: value?.offersEnabledConfigured === true ? value.offersEnabled === true : defaultSiteContent.offersEnabled,
    offersEnabledConfigured: value?.offersEnabledConfigured === true,
    promoBar: {
      ...defaultSiteContent.promoBar,
      ...(value?.promoBar && typeof value.promoBar === 'object' ? value.promoBar : {}),
    },
    productTypes: productTypes.length ? productTypes : defaultSiteContent.productTypes,
    productTypeCovers,
    storeLogo: typeof value?.storeLogo === 'string' && !isRetiredBundledMedia(value.storeLogo) ? value.storeLogo : defaultSiteContent.storeLogo,
    whatsappNumber: typeof value?.whatsappNumber === 'string' ? value.whatsappNumber : defaultSiteContent.whatsappNumber,
    feedbackEmail: typeof value?.feedbackEmail === 'string' ? value.feedbackEmail.trim() : defaultSiteContent.feedbackEmail,
    tutorialsConfigured,
    reelsConfigured,
    tutorials: {
      ...defaultSiteContent.tutorials,
      ...(value?.tutorials && typeof value.tutorials === 'object' ? value.tutorials : {}),
      title: value?.tutorials?.title || defaultSiteContent.tutorials.title,
      entries: tutorialEntries,
    },
    reels: {
      ...defaultSiteContent.reels,
      ...(value?.reels && typeof value.reels === 'object' ? value.reels : {}),
      title: value?.reels?.title || defaultSiteContent.reels.title,
      entries: reelsEntries,
    },
    collectionVideo: {
      url: collectionVideoUrl,
      hidden: value?.collectionVideo?.hidden === true,
    },
    policies: {
      ...defaultSiteContent.policies,
      ...(value?.policies && typeof value.policies === 'object' ? value.policies : {}),
    },
    hero: {
      ...defaultSiteContent.hero,
      ...(value?.hero && typeof value.hero === 'object' ? value.hero : {}),
      eyebrow: value?.hero?.eyebrow || defaultSiteContent.hero.eyebrow,
      titleLine1: value?.hero?.titleLine1 || defaultSiteContent.hero.titleLine1,
      titleLine2: value?.hero?.titleLine2 || defaultSiteContent.hero.titleLine2,
      titleLine3: value?.hero?.titleLine3 || defaultSiteContent.hero.titleLine3,
      description: value?.hero?.description || defaultSiteContent.hero.description,
      primaryButton: value?.hero?.primaryButton || defaultSiteContent.hero.primaryButton,
      image: heroImage,
      media: heroMedia,
    },
    story: {
      ...defaultSiteContent.story,
      ...(value?.story && typeof value.story === 'object' ? value.story : {}),
      eyebrow: value?.story?.eyebrow || defaultSiteContent.story.eyebrow,
      title: value?.story?.title || defaultSiteContent.story.title,
      highlight: value?.story?.highlight || defaultSiteContent.story.highlight,
      description: value?.story?.description || defaultSiteContent.story.description,
      image: value?.story?.image && !isRetiredBundledMedia(value.story.image) ? value.story.image : defaultSiteContent.story.image,
      secondaryImage: value?.story?.secondaryImage && !isRetiredBundledMedia(value.story.secondaryImage) ? value.story.secondaryImage : defaultSiteContent.story.secondaryImage,
      features: Array.isArray(value?.story?.features) && value.story.features.length
        ? value.story.features
        : defaultSiteContent.story.features,
    },
    collections: Array.isArray(value?.collections)
      ? value.collections.filter((collection) => !isRetiredBundledMedia(collection.image))
      : defaultSiteContent.collections,
  };
};

function StorefrontApp() {
  const { language, t } = useLanguage();
  const { user,isGuest } = useAuth();
  const [products, setProducts] = useState<Product[]>(readInitialProducts);
  const [cart, setCart] = useState<CartItem[]>(restoreCart);
  const [cartSessionId] = useState(readCartSessionId);
  const [cartOpen, setCartOpen] = useState(false);
  const [cartDrawerLoaded, setCartDrawerLoaded] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [accountPanelLoaded, setAccountPanelLoaded] = useState(false);
  const [wishlist, setWishlist] = useState<WishlistItem[]>(restoreWishlist);
  const [siteContent, setSiteContent] = useState<SiteContent>(() => mergeSiteContent(readStored<Partial<SiteContent>>('moon-face-site-content', {})));

  const openCartDrawer = () => {
    setCartDrawerLoaded(true);
    setCartOpen(true);
  };
  const openAccountPanel = () => {
    setAccountPanelLoaded(true);
    setAccountOpen(true);
  };

  useEffect(() => {
    writeStored('moon-face-cart', cart);
  }, [cart]);
  useEffect(() => {
    writeStored('moon-face-wishlist', wishlist);
  }, [wishlist]);
  useEffect(() => {
    writeStored('moon-face-products-cache', products);
  }, [products]);
  useEffect(() => {
    writeStored('moon-face-site-content', siteContent);
  }, [siteContent]);
  useEffect(() => {
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempt = 0;
    let loading = false;
    let lastRefreshAt = 0;

    const refresh = async () => {
      if (!active || loading || !navigator.onLine) return;
      loading = true;
      lastRefreshAt = Date.now();
      const [productsResult, contentResult] = await Promise.allSettled([loadProducts(), loadSiteContent()]);
      loading = false;
      if (!active) return;

      if (productsResult.status === 'fulfilled') {
        const catalog = normalizeProducts(productsResult.value ?? defaultProducts);
        const availableCatalog = productsResult.value === null ? defaultProducts : catalog;
        const hasDisplayOrder = availableCatalog.length > 0 && availableCatalog.every((product) => Number.isFinite(product.displayOrder));
        const restored = availableCatalog
          .sort((a, b) => hasDisplayOrder
            ? (a.displayOrder || 0) - (b.displayOrder || 0)
            : Number(b.id) - Number(a.id))
          .map((product, index) => ({ ...product, displayOrder: hasDisplayOrder ? product.displayOrder : index }));
        setProducts(restored);
      }

      if (contentResult.status === 'fulfilled') {
        setSiteContent(mergeSiteContent(contentResult.value));
      }

      if (productsResult.status === 'rejected' || contentResult.status === 'rejected') {
        retryAttempt += 1;
        const delay = Math.min(5000 * 2 ** Math.min(retryAttempt - 1, 6), 300000) + Math.random() * 1000;
        retryTimer = setTimeout(() => void refresh(), delay);
        return;
      }

      retryAttempt = 0;
    };

    const refreshWhenOnline = () => {
      if (!navigator.onLine || Date.now() - lastRefreshAt < 60_000) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      retryAttempt = 0;
      void refresh();
    };

    window.addEventListener('online', refreshWhenOnline);
    void refresh();

    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('online', refreshWhenOnline);
    };
  }, []);
  useEffect(() => {
    let active = true;
    const refreshAssistantChanges = async () => {
      try {
        const [catalog, content] = await Promise.all([loadProducts(), loadSiteContent()]);
        if (!active) return;
        setProducts(normalizeProducts(catalog ?? defaultProducts).sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0)));
        setSiteContent(mergeSiteContent(content));
      } catch (error) {
        console.error('تعذر تحديث المتجر بعد تأكيد تغيير المساعد', error);
      }
    };
    window.addEventListener('moon-face:assistant-change-confirmed', refreshAssistantChanges);
    return () => {
      active = false;
      window.removeEventListener('moon-face:assistant-change-confirmed', refreshAssistantChanges);
    };
  }, []);
  const addToCart = (product: Product, selectedColor: string) => {
    const selectedColorData = product.colors?.find((color) => color.name === selectedColor);
    const colorAvailable = selectedColorData?.available ?? true;
    if (!selectedColor || !colorAvailable) return;
    playStoreSound('cart');

    const lineId = `${product.id}:${selectedColor}`;
    const selectedImage = selectedColorData?.image || product.image;
    setCart((items) => {
      const existing = items.find((item) => item.lineId === lineId);
      return existing
        ? items.map((item) => item.lineId === lineId ? { ...item, quantity: item.quantity + 1 } : item)
        : [...items, { ...product, image: selectedImage, quantity: 1, selectedColor, lineId }];
    });
    document.dispatchEvent(new Event('moon-face:cart-added'));
  };
  const changeQuantity = (lineId: string, delta: number) => setCart((items) => items.map((item) => item.lineId === lineId ? { ...item, quantity: item.quantity + delta } : item).filter((item) => item.quantity > 0));
  const saveProducts = async (next: Product[] = products) => {
    const ordered = normalizeProducts(next).map((product, index) => ({ ...product, displayOrder: index }));
    const previousMedia = collectStoredMedia(products);
    const saved = await persistProducts(ordered);
    const savedOrdered = normalizeProducts(saved).sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));
    setProducts(savedOrdered);
    try {
      const [archivedProducts, savedSiteContent] = await Promise.all([loadArchivedProducts(), loadSiteContent()]);
      const retainedMedia = collectStoredMedia([ordered, archivedProducts, savedSiteContent]);
      const cleanupResults = await Promise.allSettled([...previousMedia].filter((url) => !retainedMedia.has(url)).map(deleteStoredMedia));
      if (cleanupResults.some((result) => result.status === 'rejected')) throw new Error();
    } catch {
      throw new Error('تم حفظ المنتجات في قاعدة البيانات، لكن تعذر حذف بعض الصور القديمة من التخزين.');
    }
  };
  const saveSiteContent = async (next: SiteContent) => {
    const merged = mergeSiteContent(next);
    await persistSiteContent(merged);
    setSiteContent(merged);
    const previousMedia = collectStoredMedia(siteContent);
    const archivedProducts = await loadArchivedProducts();
    const retainedMedia = collectStoredMedia([merged, products, archivedProducts]);
    const cleanupResults = await Promise.allSettled([...previousMedia].filter((url) => !retainedMedia.has(url)).map(deleteStoredMedia));
    if (cleanupResults.some((result) => result.status === 'rejected')) {
      throw new Error('تم حفظ محتوى المتجر في قاعدة البيانات، لكن تعذر حذف بعض الوسائط القديمة من التخزين.');
    }
  };
  const toggleWishlist = (product: Product, selectedColor: string) => {
    const isAdding = !wishlist.some((item) => item.id === product.id);
    if (isAdding) playStoreSound('like');
    setWishlist((current) => current.some((item) => item.id === product.id)
      ? current.filter((item) => item.id !== product.id)
      : [...current, { ...product, selectedColor }]);
    if (isAdding) document.dispatchEvent(new Event('moon-face:wishlist-added'));
  };
  return (
    <div className="min-h-screen relative isolate">
      <div className="store-fabric-backdrop" aria-hidden="true"><div className="store-fabric-sheet store-fabric-sheet-left" /><div className="store-fabric-sheet store-fabric-sheet-right" /></div>
      <div className="relative z-[1]">
      <div aria-hidden="true" className="store-loader-screen fixed inset-0 z-[100] grid place-items-center bg-[#3B2A22] text-[#f6f3e8]">
          <motion.div initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4 }} className="flex flex-col items-center gap-5">
            <img src={toWebpStorageUrl(siteContent.storeLogo)} alt="Moon Face" className="w-44 sm:w-56" decoding="async" fetchPriority="high" />
            <span className="h-1 w-36 overflow-hidden rounded-full bg-white/15"><motion.span initial={{ width: '12%' }} animate={{ width: '100%' }} transition={{ duration: 0.52, ease: 'easeInOut' }} className="block h-full rounded-full bg-[#b9bc93]" /></span>
          </motion.div>
      </div>
      <Navbar
        products={products}
        storeLogo={siteContent.storeLogo}
        onCartOpen={openCartDrawer}
        onAccountOpen={openAccountPanel}
        isSignedIn={Boolean(user)}
        isGuest={isGuest}
        cartCount={cart.reduce((sum, item) => sum + item.quantity, 0)}
        wishlist={wishlist}
        onToggleWishlist={toggleWishlist}
      />
      <PromotionBar settings={siteContent.promoBar} />
      <EditorialHero key={language} content={siteContent.hero} featuredImage={products[0]?.image} language={language} />
      {siteContent.offersEnabled && <SpecialOffers products={products} onAdd={addToCart} wishlist={wishlist} onToggleWishlist={toggleWishlist} onRequireAuth={() => setAccountOpen(true)} />}
      <ProductShowcase products={products} productTypes={siteContent.productTypes} productTypeCovers={siteContent.productTypeCovers} tutorials={siteContent.tutorials} collectionVideo={siteContent.collectionVideo} onAdd={addToCart} wishlist={wishlist} onToggleWishlist={toggleWishlist} onRequireAuth={() => setAccountOpen(true)} />
      {siteContent.collections.length > 0 && <Collections collections={siteContent.collections} onSelectCollection={() => document.getElementById('products')?.scrollIntoView({ behavior: 'smooth' })} />}
      <ReelsSection entries={siteContent.reels.entries} products={products} onRequireAuth={() => setAccountOpen(true)} />
      <FeedbackSection recipient={siteContent.feedbackEmail} />
      <LiveSocialProof products={products} paused={cartOpen || accountOpen} />
      {Object.values(siteContent.story).some((value) => typeof value === 'string' ? value.trim() : Array.isArray(value) && value.length > 0) && <Benefits content={siteContent.story} />}
      <Footer policies={siteContent.policies} />
      <button onClick={openCartDrawer} className="fixed bottom-5 right-5 z-40 w-14 h-14 rounded-full bg-[#563C2E] text-white shadow-xl flex items-center justify-center hover:scale-110 hover:bg-moon-face-800 transition-all duration-300" aria-label={t('openCart')}>
        <ShoppingBag className="w-6 h-6" />
        <span className="absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-[#f6f3e8] bg-[#a56c4f] px-1 text-xs font-bold leading-none text-white shadow-sm">{cart.reduce((sum, item) => sum + item.quantity, 0)}</span>
      </button>
      {cartDrawerLoaded && <Suspense fallback={null}><CartDrawer open={cartOpen} items={cart} sessionId={cartSessionId} whatsappNumber={siteContent.whatsappNumber} onClose={() => setCartOpen(false)} onChange={changeQuantity} onClear={() => setCart([])} /></Suspense>}
      <SpinWheel />
      <ScrollToTopButton />
      <PullToRefresh />
      {accountPanelLoaded && <Suspense fallback={null}><AccountPanel open={accountOpen} products={products} siteContent={siteContent} onSaveProducts={saveProducts} onSaveSiteContent={saveSiteContent} onClose={() => setAccountOpen(false)} /></Suspense>}
      </div>
    </div>
  );
}

export default function App() {
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
  if (pathname === '/privacy-policy') return <LegalPage page="privacy" />;
  if (pathname === '/terms-and-conditions') return <LegalPage page="terms" />;
  return <StorefrontApp />;
}