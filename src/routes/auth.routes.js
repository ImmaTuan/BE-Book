import {Router} from 'express';
import {rateLimit} from 'express-rate-limit';
import {login,logout,me,refresh,register,resendRegistrationOtp,verifyRegistration} from '../controllers/auth.controller.js';
import { authenticate, requireCustomer } from '../middleware/auth.js';
import {getOwnProfile,updateOwnProfile} from '../controllers/user.controller.js';
import { confirmPasswordReset, passwordResetRequestHandler } from '../controllers/password-reset.controller.js';
const router=Router();
const limiter=rateLimit({windowMs:15*60*1000,limit:30,standardHeaders:true,legacyHeaders:false,message:{message:'Quá nhiều lần đăng nhập, thử lại sau'}});
const registrationLimiter=rateLimit({windowMs:15*60*1000,limit:5,standardHeaders:true,legacyHeaders:false,message:{message:'Quá nhiều yêu cầu mã xác minh. Thử lại sau 15 phút.'}});
const passwordResetLimiter = limit => rateLimit({
  windowMs: 15 * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false,
  message: { message: 'Quá nhiều yêu cầu đặt lại mật khẩu. Thử lại sau 15 phút.' },
});
router.post('/login',limiter,login);
router.post('/admin/login',limiter,login);
router.post('/register',registrationLimiter,register);
router.post('/register/resend',registrationLimiter,resendRegistrationOtp);
router.post('/register/verify',registrationLimiter,verifyRegistration);
router.post('/password-reset/request', passwordResetLimiter(5), passwordResetRequestHandler());
router.post('/password-reset/confirm', passwordResetLimiter(20), confirmPasswordReset);
router.post('/refresh', limiter, refresh);
router.post('/logout', limiter, logout);
router.get('/me',authenticate,me);
router.get('/me/profile', authenticate, requireCustomer, getOwnProfile);
router.patch('/me/profile', authenticate, requireCustomer, updateOwnProfile);
export default router;
