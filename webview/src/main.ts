import { createApp } from 'vue';
import App from './App.vue';
import { vPathLinks } from './utils/pathLinks';
import './styles/theme.css';

createApp(App).directive('path-links', vPathLinks).mount('#app');
