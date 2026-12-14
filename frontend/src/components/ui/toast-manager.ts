import { Toast } from "@base-ui/react/toast";

/** Single app-wide toast manager (kept in its own module to avoid Vite HMR duplicates). */
export const toastManager = Toast.createToastManager();
