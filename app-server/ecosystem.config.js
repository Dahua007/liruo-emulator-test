module.exports = {
  apps: [
    {
      name: 'chanlin-server',
      script: 'app.js',
      cwd: './',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      env: {
        NODE_ENV: 'development'
      },
      env_production: {
        NODE_ENV: 'production'
      },
      // 日志配置
      out_file: './logs/out.log',
      error_file: './logs/error.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      merge_logs: true,
      // 日志大小限制（pm2原生不支持自动分割，上线后建议使用pm2-logrotate或系统logrotate）
      // max_size: '10MB',
      // retain: 30
    }
  ]
};
