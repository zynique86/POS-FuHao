// One page container for every admin screen (plus Cashier and Restock), so they all share the same
// width and side gaps. Full screen width, with a side gap that grows a bit
// on bigger screens: 16px phone · 24px tablet · 40px laptop · 64px wide.
export const ADMIN_MAIN =
  'min-h-[calc(100vh-56px)] w-full px-4 sm:px-6 lg:px-10 2xl:px-16 py-6 md:py-8';
